/**
 * ML AI provider extension for pi.
 *
 * Auth chain per request:
 *   API token from pi auth (/login <token>, stored as the 'mlai' provider credential)
 *     -> POST /api/laptop {action:'start'}  -> short-lived run token
 *     -> OpenAI-compatible gateway /api/model/v1/chat/completions with run token
 *     -> POST /api/laptop {action:'finish'}
 *
 * Tokens are never logged or written to files.
 */

import { readStoredCredential } from "@earendil-works/pi-coding-agent";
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
	{
		type: "chat" as const,
		id: "pixis-opus",
		name: "Pixis Opus",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 64000,
	},
];

function getApiToken(): string {
	const stored = readStoredCredential("mlai") as { key?: unknown } | string | undefined;
	const key = typeof stored === "object" && stored !== null ? stored.key : stored;
	if (typeof key === "string" && key.trim()) return key.trim();
	const envToken = process.env.MLAI_API_TOKEN?.trim();
	if (envToken) return envToken;
	throw new Error(
		"No ML AI API token. Run /login <token> (stored as the 'mlai' provider credential) or set MLAI_API_TOKEN.",
	);
}

async function startRun(apiToken: string, signal?: AbortSignal): Promise<{ runToken: string; gateway: string }> {
	const response = await fetch(`${ORIGIN}/api/laptop`, {
		method: "POST",
		headers: { ...CLIENT_HEADERS, "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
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
		const safe = source.split(apiToken).join("<redacted>").slice(0, 200);
		const detail = safe ? `: ${safe}` : "";
		throw new Error(`ML AI run start failed: HTTP ${response.status}${detail}`);
	}
	return { runToken: data.token, gateway: data.gateway ?? GATEWAY };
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

interface ActiveRun {
	runToken: string;
	gateway: string;
	// Aggregate usage across every model call within the agent loop; reported
	// once in the single terminal finish.
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
	};
}

interface PendingFinish {
	runToken: string;
	state: "aborted" | "completed";
	usage: ActiveRun["usage"];
}

let activeRun: ActiveRun | null = null;
let pendingFinish: Promise<void> | null = null;

function addUsage(target: ActiveRun["usage"], u: ActiveRun["usage"]): void {
	target.input += u.input;
	target.output += u.output;
	target.cacheRead += u.cacheRead;
	target.cacheWrite += u.cacheWrite;
	target.totalTokens += u.totalTokens;
}

function zeroUsage(): ActiveRun["usage"] {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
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
		// Merge the static fallback list with the live gateway catalog so
		// extension models (e.g. pixis-opus) survive a live refresh that does not
		// know about them.
		refreshModels: async (context) => {
			const byId = new Map(FALLBACK_MODELS.map((m) => [m.id, m]));
			try {
				const ids = await fetchModels(context.signal);
				for (const id of ids) {
					if (!byId.has(id)) byId.set(id, toChatModel(id));
				}
			} catch {
				// Offline or gateway error: keep the static list only.
			}
			return [...byId.values()];
		},
		// A run is a container for the whole task: start it once per agent loop,
		// aggregate usage across all model calls inside it, and send exactly one
		// finish with the run token and total usage at the terminal state.
		onAgentStart: async () => {
			try {
				const apiToken = getApiToken();
				const { runToken, gateway } = await startRun(apiToken);
				activeRun = { runToken, gateway, usage: zeroUsage() };
			} catch {
				activeRun = null; // streamSimple will surface the failure per request
			}
		},
		onAgentSettled: async (aborted: boolean) => {
			const run = activeRun;
			activeRun = null;
			if (!run) return;
			const state: PendingFinish["state"] = aborted ? "aborted" : "completed";
			// Snapshot the aggregate usage (run is a local ref) and chain finishes
			// so runs close in order even under overlapping agent loops.
			const promise = (pendingFinish ?? Promise.resolve())
				.catch(() => {})
				.then(() =>
					fetch(`${ORIGIN}/api/laptop`, {
						method: "POST",
						headers: { ...CLIENT_HEADERS, "Content-Type": "application/json", Authorization: `Bearer ${run.runToken}` },
						body: JSON.stringify({ action: "finish", state, usage: run.usage }),
					}).catch(() => {}),
				)
				.then(() => {
					if (pendingFinish === promise) pendingFinish = null;
				});
			pendingFinish = promise;
		},

		streamSimple: (model, context, options) => {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				try {
					if (!activeRun) {
						const apiToken = getApiToken();
						const { runToken, gateway } = await startRun(apiToken, options?.signal);
						activeRun = { runToken, gateway, usage: zeroUsage() };
					}
					const run = activeRun;
					const inner = openAICompletionsApi().streamSimple(
						{ ...model, baseUrl: run.gateway },
						context,
						{
							...options,
							apiKey: run.runToken,
							headers: { ...CLIENT_HEADERS, ...(options?.headers ?? {}) },
						},
					);
					for await (const event of inner) {
						if (event.type === "message_end" && event.message?.usage) {
							const u = event.message.usage;
							addUsage(run.usage, {
								input: u.input ?? 0,
								output: u.output ?? 0,
								cacheRead: u.cacheRead ?? 0,
								cacheWrite: u.cacheWrite ?? 0,
								totalTokens: u.totalTokens ?? 0,
							});
						}
						stream.push(event);
					}
					// Finish happens in agent_settled (terminal state), not per request.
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
