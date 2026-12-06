/**
 * ML AI provider extension for pi.
 *
 * Auth chain:
 *   API (device) token resolved by pi (`/login mlai`, or MLAI_API_TOKEN)
 *     -> POST /api/laptop {action:'start'}  -> short-lived run token
 *     -> OpenAI-compatible gateway /api/model/v1/chat/completions with run token
 *     -> POST /api/laptop {action:'finish'}
 *
 * Run lifecycle: one ML AI run spans one agent cycle — the prompt, every model
 * request and tool call that follows it, including pi's automatic retries,
 * compaction retries and queued continuations — from the first `agent_start`
 * until `agent_settled`. The run is opened lazily on the first ML AI request of
 * the cycle and closed by exactly one finish carrying the aggregate usage.
 * Requests outside an agent cycle (manual /compact, cache warming, extension
 * completions) get their own one-request run.
 *
 * Tokens are never logged or written to files.
 */

import type { AssistantMessage, AssistantMessageEventStream, Model, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ORIGIN = "https://mlai-mini-code.vercel.app";
const GATEWAY = `${ORIGIN}/api/model/v1`;
const PROJECT_ID = process.env.MLAI_PROJECT_ID?.trim();
const MODEL_PREFIX = "mlai/";
const CONTROL_TIMEOUT_MS = 15_000;

const CLIENT_HEADERS: Record<string, string> = {
	"X-MLAI-Client": "pi-mlai",
	"X-MLAI-Version": "0.1.0",
	"X-MLAI-Protocol": "1",
};

function chatModel(id: string, name = id) {
	return {
		type: "chat" as const,
		id,
		name,
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 64000,
	};
}

const FALLBACK_MODELS = [chatModel("mlai/mlai-code", "ML AI Code"), chatModel("mlai/pixis-opus", "Pixis Opus")];

/** The live catalog reports bare ids ("mlai-code"); pi models are namespaced ("mlai/mlai-code"). */
function toModelId(gatewayId: string): string {
	return gatewayId.includes("/") ? gatewayId : `${MODEL_PREFIX}${gatewayId}`;
}

// ---------------------------------------------------------------------------
// Usage helpers
// ---------------------------------------------------------------------------

type RunUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };

function zeroUsage(): RunUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
}

function addUsage(target: RunUsage, u: Partial<Usage> | undefined): void {
	if (!u) return;
	target.input += u.input ?? 0;
	target.output += u.output ?? 0;
	target.cacheRead += u.cacheRead ?? 0;
	target.cacheWrite += u.cacheWrite ?? 0;
	target.totalTokens += u.totalTokens ?? 0;
}

function errorMessage(model: Model<any>, reason: "aborted" | "error", message: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...zeroUsage(), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: reason,
		errorMessage: message,
		timestamp: Date.now(),
	};
}

// ---------------------------------------------------------------------------
// Control plane (/api/laptop)
// ---------------------------------------------------------------------------

function withTimeout(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(CONTROL_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function redact(text: string, secrets: string[]): string {
	let out = text;
	for (const s of secrets) if (s) out = out.split(s).join("<redacted>");
	return out.slice(0, 200);
}

interface Run {
	runToken: string;
	gateway: string;
	usage: RunUsage;
}

async function startRun(apiToken: string, signal?: AbortSignal): Promise<Run> {
	if (!PROJECT_ID) throw new Error("ML AI project id is required: set MLAI_PROJECT_ID.");
	const response = await fetch(`${ORIGIN}/api/laptop`, {
		method: "POST",
		headers: { ...CLIENT_HEADERS, "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
		body: JSON.stringify({ action: "start", project: PROJECT_ID, title: "pi session" }),
		signal: withTimeout(signal),
	});
	const raw = await response.text().catch(() => "");
	let data: { token?: unknown; gateway?: unknown; error?: unknown } | null = null;
	try {
		data = raw ? JSON.parse(raw) : null;
	} catch {
		data = null; // non-JSON body (e.g. platform HTML error page)
	}
	if (!response.ok || typeof data?.token !== "string" || !data.token) {
		// Surface the server's reason, capped and with any echoed token redacted.
		const source = typeof data?.error === "string" ? data.error : response.statusText;
		const safe = redact(source, [apiToken]);
		throw new Error(`ML AI run start failed: HTTP ${response.status}${safe ? `: ${safe}` : ""}`);
	}
	return { runToken: data.token, gateway: resolveGateway(data.gateway), usage: zeroUsage() };
}

/** The run token is only ever sent to an HTTPS gateway. */
function resolveGateway(value: unknown): string {
	if (typeof value !== "string" || !value) return GATEWAY;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("ML AI run start failed: invalid gateway URL");
	}
	if (url.protocol !== "https:") throw new Error("ML AI run start failed: gateway must use HTTPS");
	return value.replace(/\/+$/, "");
}

async function finishRun(run: Run, state: "aborted" | "completed"): Promise<void> {
	await fetch(`${ORIGIN}/api/laptop`, {
		method: "POST",
		headers: { ...CLIENT_HEADERS, "Content-Type": "application/json", Authorization: `Bearer ${run.runToken}` },
		body: JSON.stringify({ action: "finish", state, usage: run.usage }),
		signal: withTimeout(),
	}).catch(() => {}); // best effort; the server expires abandoned runs
}

async function fetchModels(signal?: AbortSignal): Promise<string[]> {
	const response = await fetch(`${GATEWAY}/models`, {
		headers: { ...CLIENT_HEADERS, Accept: "application/json" },
		signal: withTimeout(signal),
	});
	if (!response.ok) throw new Error(`ML AI model list failed: HTTP ${response.status}`);
	const data = (await response.json()) as { data?: { id?: unknown }[] } | { id?: unknown }[];
	const items = Array.isArray(data) ? data : (data.data ?? []);
	return items.flatMap((m) => (typeof m?.id === "string" ? [m.id] : []));
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

/** One agent cycle: first agent_start .. agent_settled. */
interface Cycle {
	/** Single-flight run start; null until the first ML AI request of the cycle. */
	run: Promise<Run> | null;
}

export default function (pi: ExtensionAPI) {
	let cycle: Cycle | null = null;
	// Finishes are serialized so runs close in order; shutdown awaits the tail.
	let finishTail: Promise<void> = Promise.resolve();

	const queueFinish = (run: Promise<Run> | null, state: "aborted" | "completed") => {
		if (!run) return;
		finishTail = finishTail.then(() => run.then((r) => finishRun(r, state), () => {})); // failed start: nothing to finish
	};

	const closeCycle = (state: "aborted" | "completed") => {
		const current = cycle;
		cycle = null;
		queueFinish(current?.run ?? null, state);
	};

	pi.on("agent_start", () => {
		// agent_start fires again for retries, compaction retries and queued
		// continuations; those belong to the same cycle and the same run.
		cycle ??= { run: null };
	});

	pi.on("agent_settled", (event) => {
		closeCycle(event.aborted ? "aborted" : "completed");
	});

	pi.on("session_shutdown", async () => {
		closeCycle("aborted"); // quit mid-cycle
		await finishTail;
	});

	const acquireRun = (apiToken: string, signal?: AbortSignal): { run: Promise<Run>; ephemeral: boolean } => {
		if (!cycle) return { run: startRun(apiToken, signal), ephemeral: true };
		const owner = cycle;
		if (!owner.run) {
			const started = startRun(apiToken, signal);
			owner.run = started;
			// A failed start must not poison the cycle: the next request (e.g. pi's
			// auto-retry) tries again.
			started.catch(() => {
				if (owner.run === started) owner.run = null;
			});
		}
		return { run: owner.run, ephemeral: false };
	};

	pi.registerProvider("mlai", {
		name: "ML AI",
		baseUrl: GATEWAY,
		api: "openai-completions",
		// Stored `/login mlai` credential wins; otherwise fall back to the env var.
		apiKey: "$MLAI_API_TOKEN",
		models: FALLBACK_MODELS,
		// Static models are kept even when the live catalog does not list them.
		refreshModels: async (context) => {
			const byId = new Map(FALLBACK_MODELS.map((m) => [m.id, m]));
			try {
				for (const id of (await fetchModels(context.signal)).map(toModelId)) {
					if (!byId.has(id)) byId.set(id, chatModel(id));
				}
			} catch {
				// Offline or gateway error: keep the static list.
			}
			return [...byId.values()];
		},

		streamSimple: (model, context, options): AssistantMessageEventStream => {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				let acquired: { run: Promise<Run>; ephemeral: boolean } | null = null;
				try {
					const apiToken = options?.apiKey?.trim();
					if (!apiToken) {
						throw new Error("No ML AI API token. Run /login mlai or set MLAI_API_TOKEN.");
					}
					acquired = acquireRun(apiToken, options?.signal);
					const run = await acquired.run;
					const inner = openAICompletionsApi().streamSimple({ ...model, baseUrl: run.gateway }, context, {
						...options,
						apiKey: run.runToken,
						headers: { ...CLIENT_HEADERS, ...(options?.headers ?? {}) },
					});
					for await (const event of inner) {
						if (event.type === "done") addUsage(run.usage, event.message.usage);
						else if (event.type === "error") addUsage(run.usage, event.error.usage);
						stream.push(event);
					}
					stream.end();
				} catch (error) {
					const aborted = options?.signal?.aborted === true;
					const message = aborted ? "Request aborted" : error instanceof Error ? error.message : String(error);
					const reason = aborted ? "aborted" : "error";
					stream.push({ type: "error", reason, error: errorMessage(model, reason, message) });
					stream.end();
				} finally {
					if (acquired?.ephemeral) {
						queueFinish(acquired.run, options?.signal?.aborted ? "aborted" : "completed");
					}
				}
			})();
			return stream;
		},
	});
}
