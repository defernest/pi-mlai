/**
 * ML AI provider extension for pi.
 *
 * Auth chain per request:
 *   device token (macOS keychain, service "ML AI Code", account "device-token")
 *     -> POST /api/laptop {action:'start'}  -> short-lived run token
 *     -> OpenAI-compatible gateway /api/model/v1/chat/completions with run token
 *     -> POST /api/laptop {action:'finish'}
 *
 * Tokens are never logged or written to files.
 */

import { execFile } from "node:child_process";
import { createAssistantMessageEventStream, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ORIGIN = "https://mlai-mini-code.vercel.app";
const GATEWAY = `${ORIGIN}/api/model/v1`;

const CLIENT_HEADERS: Record<string, string> = {
	"X-MLAI-Client": "pi-mlai",
	"X-MLAI-Version": "0.1.0",
	"X-MLAI-Protocol": "1",
};

const FALLBACK_MODELS = [
	{
		type: "chat" as const,
		id: "mlai-code",
		name: "ML AI Code",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 64000,
	},
];

function getDeviceToken(): Promise<string> {
	return new Promise((resolve, reject) => {
		const envToken = process.env.MLAI_DEVICE_TOKEN?.trim();
		if (envToken) {
			resolve(envToken);
			return;
		}
		// macOS keychain lookup, exactly as specified by the user:
		// security find-generic-password -s "ML AI Code" -a "device-token" -w
		// argv entries only; the token value never appears in argv, files or logs.
		execFile("security", ["find-generic-password", "-s", "ML AI Code", "-a", "device-token", "-w"], (error, stdout) => {
			if (error || !stdout.trim()) {
				reject(
					new Error(
						"No ML AI device token. Save it in the macOS keychain (service 'ML AI Code', account 'device-token') or set MLAI_DEVICE_TOKEN.",
					),
				);
				return;
			}
			resolve(stdout.trim());
		});
	});
}

async function startRun(deviceToken: string, signal?: AbortSignal): Promise<{ runToken: string; gateway: string }> {
	const response = await fetch(`${ORIGIN}/api/laptop`, {
		method: "POST",
		headers: { ...CLIENT_HEADERS, "Content-Type": "application/json", Authorization: `Bearer ${deviceToken}` },
		body: JSON.stringify({ action: "start", title: "pi session" }),
		signal,
	});
	const raw = await response.text().catch(() => "");
	let data: { token?: string; gateway?: string; error?: string } | null = null;
	if (raw) {
		try {
			data = JSON.parse(raw) as { token?: string; gateway?: string; error?: string };
		} catch {
			data = null; // non-JSON body (e.g. platform HTML error page)
		}
	}
	if (!response.ok || !data?.token) {
		// Surface the server's reason (e.g. "Invalid or revoked API key"); fall
		// back to statusText for non-JSON bodies. The detail is capped and any
		// echoed token material is redacted before it reaches the pi UI.
		const source = data && typeof data.error === "string" ? data.error : response.statusText;
		const safe = source.split(deviceToken).join("<redacted>").slice(0, 200);
		const detail = safe ? `: ${safe}` : "";
		throw new Error(`ML AI run start failed: HTTP ${response.status}${detail}`);
	}
	return { runToken: data.token, gateway: data.gateway ?? GATEWAY };
}

async function finishRun(runToken: string): Promise<void> {
	await fetch(`${ORIGIN}/api/laptop`, {
		method: "POST",
		headers: { ...CLIENT_HEADERS, "Content-Type": "application/json", Authorization: `Bearer ${runToken}` },
		body: JSON.stringify({ action: "finish", state: "completed" }),
	}).catch(() => {});
}

interface GatewayModelInfo {
	id?: string;
	owned_by?: string;
}

async function fetchModels(signal?: AbortSignal): Promise<string[]> {
	const response = await fetch(`${GATEWAY}/models`, { headers: { Accept: "application/json" }, signal });
	if (!response.ok) throw new Error(`ML AI model list failed: HTTP ${response.status}`);
	const data = (await response.json()) as { data?: GatewayModelInfo[] } | GatewayModelInfo[];
	const items = Array.isArray(data) ? data : (data.data ?? []);
	return items.flatMap((m) => (typeof m?.id === "string" ? [m.id] : []));
}

function toChatModel(id: string) {
	return {
		type: "chat" as const,
		id,
		name: id,
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 64000,
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("mlai", {
		name: "ML AI",
		baseUrl: GATEWAY,
		api: "openai-completions",
		models: FALLBACK_MODELS,
		// Live catalog from the gateway; falls back to the static list offline.
		refreshModels: async (context) => {
			try {
				const ids = await fetchModels(context.signal);
				return ids.length > 0 ? ids.map(toChatModel) : FALLBACK_MODELS;
			} catch {
				return FALLBACK_MODELS;
			}
		},
		streamSimple: (model, context, options) => {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				try {
					const deviceToken = await getDeviceToken();
					const { runToken, gateway } = await startRun(deviceToken, options?.signal);
					try {
						const inner = openAICompletionsApi().streamSimple(
							{ ...model, baseUrl: gateway },
							context,
							{
								...options,
								apiKey: runToken,
								headers: { ...CLIENT_HEADERS, ...(options?.headers ?? {}) },
							},
						);
						for await (const event of inner) stream.push(event);
					} finally {
						await finishRun(runToken);
					}
					stream.end();
				} catch (error) {
					if (options?.signal?.aborted) {
						stream.end();
						return;
					}
					stream.push({
						type: "error",
						reason: "error",
						error: {
							role: "assistant",
							content: [],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "error",
							errorMessage: error instanceof Error ? error.message : String(error),
							timestamp: Date.now(),
						},
					});
					stream.end();
				}
			})();
			return stream;
		},
	});
}
