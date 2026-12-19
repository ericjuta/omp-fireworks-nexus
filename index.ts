// Fireworks Nexus (https://docs.fireworks.ai/nexus) as an omp provider.
//
// Nexus is a plan on a Fireworks account, separate from a pay-per-token key.
// Its key serves only the Nexus router — `auto`, `nexus` or `firerouter` — never
// a named model: asking for `glm-5p3` or `deepseek-v4p1-flash` directly returns
// FORBIDDEN. The router picks a Fireworks open model per turn and, once an
// Anthropic/OpenAI credential is attached to the Nexus account, may pick Claude
// or GPT instead. Every response body names the model that actually ran, so
// this extension records it as `upstreamModel`.
//
// Fireworks prices the router per served backend, so the model cost table here
// is all zeros and the real per-turn charge is taken from `usage.cost` that
// Fireworks reports in its own usage payload.
//
// No key is stored in this package. The provider's `apiKey` is a `!` command
// resolved at request time: $FIREWORKS_NEXUS_API_KEY if set, otherwise
// `op read "$FIREWORKS_NEXUS_KEY_OP_REF"` (optionally with a service-account
// token from $FIREWORKS_NEXUS_OP_TOKEN_FILE). See README for setup.

import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
} from "@oh-my-pi/pi-ai";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { AssistantMessageEventStream as EventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createGzipCompressor } from "./src/compression.ts";
import { type NexusOutcome, tapNexusEvents } from "./src/sse.ts";
import { nexusUsageProvider } from "./src/usage.ts";

const PROVIDER = "fireworks-nexus";
const BASE_URL = "https://api.fireworks.ai/inference/v1";
const STATUS_KEY = "fireworks-nexus-route";

/**
 * Nexus resolves its key at request time instead of baking one into the
 * registration, so the package can be public and the same checkout works with
 * an environment variable or a 1Password service account.
 *
 * `op read` starts a cache daemon that idles for 24 hours unless one is already
 * running. On Linux omp waits for every process a key command leaves behind,
 * so that daemon held the command open until omp's 10 second limit and the key
 * it had already printed was thrown away ("No API key for provider"). The
 * command therefore stops the daemon its own read started: that one is a child
 * of the command's parent, while a daemon that was already running belongs to
 * another parent and is left alone.
 */
const API_KEY_COMMAND = `!if [ -n "$FIREWORKS_NEXUS_API_KEY" ]; then
	printf %s "$FIREWORKS_NEXUS_API_KEY"
	exit 0
fi
[ -n "$FIREWORKS_NEXUS_KEY_OP_REF" ] || exit 1
if [ -z "$OP_SERVICE_ACCOUNT_TOKEN" ] && [ -n "$FIREWORKS_NEXUS_OP_TOKEN_FILE" ] && [ -r "$FIREWORKS_NEXUS_OP_TOKEN_FILE" ]; then
	OP_SERVICE_ACCOUNT_TOKEN=$(cat "$FIREWORKS_NEXUS_OP_TOKEN_FILE")
	export OP_SERVICE_ACCOUNT_TOKEN
fi
key=$(op read "$FIREWORKS_NEXUS_KEY_OP_REF")
status=$?
pkill -P "$PPID" -x op 2>/dev/null
[ "$status" -eq 0 ] || exit "$status"
printf %s "$key"`;

/**
 * Router aliases the Nexus plan accepts. They select the same pool; `auto` is
 * the documented name and the other two are the aliases Fireworks' own
 * FORBIDDEN message lists. Naming any concrete model instead is refused.
 */
const ROUTER_IDS = ["auto", "nexus", "firerouter"] as const;

// Every backend Fireworks routes to reports this context length. The router's
// own catalog row reports none.
const CONTEXT_WINDOW = 1_048_576;
// Fireworks accepts more, but the slowest backends the router can pick do not
// usefully stream that far.
const MAX_TOKENS = 131_072;

export default function fireworksNexus(pi: ExtensionAPI): void {
	const compress = createGzipCompressor();

	pi.registerProvider(PROVIDER, {
		baseUrl: BASE_URL,
		api: "openai-completions",
		apiKey: API_KEY_COMMAND,
		// The plan meter is on the Nexus control plane, not the inference path;
		// this is what `omp usage` and credential ranking read.
		usage: nexusUsageProvider,
		// `reasoning` without `thinking` lets the catalog classify the effort
		// dial per served class; Fireworks itself accepts every level for `auto`.
		models: ROUTER_IDS.map(id => ({
			id,
			name: `Fireworks Nexus (${id})`,
			api: "openai-completions" as const,
			reasoning: true,
			input: ["text", "image"] as ("text" | "image")[],
			// Billed per served backend; the real charge is reported per turn.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: CONTEXT_WINDOW,
			maxTokens: MAX_TOKENS,
		})),
		stream(model, context, options) {
			if (model.api !== "openai-completions") {
				throw new Error(`omp-fireworks-nexus: ${PROVIDER}/${model.id} uses unsupported api "${model.api}"`);
			}
			const outcome: NexusOutcome = {};
			const inner = streamOpenAICompletions(model as Model<Api> as Model<"openai-completions">, context, {
				...options,
				fetch: compress(tapNexusEvents(outcome, options.fetch)),
			});
			return patchOutcome(inner, outcome);
		},
	});

	// Only a finalized assistant message confirms which backend served a request.
	let previous: string | undefined;
	pi.on("session_switch", (_, ctx) => {
		previous = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (!ctx.hasUI || message.role !== "assistant") return;
		const served = message.provider === PROVIDER ? message.upstreamModel : undefined;
		// Never render arbitrary terminal escapes from a response body.
		if (!served || !/^[a-zA-Z0-9._:/-]{1,160}$/.test(served)) {
			previous = undefined;
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const router = message.model === "auto" ? "Nexus Auto" : message.model === "firerouter" ? "Nexus FireRouter" : "Nexus";
		const label = backendLabel(served);
		ctx.ui.setStatus(STATUS_KEY, `${router} → ${label}`);
		if (previous && previous !== served) {
			const before = backendLabel(previous);
			const change = before === label ? `${previous} → ${served}` : `${before} → ${label}`;
			ctx.ui.notify(`Nexus switched: ${change}`, "info");
		}
		previous = served;
	});
}

function backendLabel(id: string): string {
	const name = id.split("/").pop() || id;
	return name
		.replace(/^deepseek-v(\d+)p(\d+)-flash(?:-\d{4})?(?:-ultrafast)?$/, "DeepSeek V$1.$2 Flash")
		.replace(/^glm-(\d+)p(\d+)-flash$/, "GLM $1.$2 Flash");
}

/**
 * Forward the provider stream, patching the terminal message with what the
 * router actually served and charged.
 */
function patchOutcome(
	inner: AssistantMessageEventStream,
	outcome: NexusOutcome,
): AssistantMessageEventStream {
	const out = new EventStream();
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "done") applyOutcome(event.message, outcome);
				else if (event.type === "error") applyOutcome(event.error, outcome);
				out.push(event);
			}
		} catch (error) {
			out.fail(error);
		}
	})();
	return out;
}

/**
 * Record the served backend and the authoritative charge. `upstreamModel` is
 * left alone when the router answered with the requested alias, which says
 * nothing about the backend.
 */
function applyOutcome(message: AssistantMessage | undefined, outcome: NexusOutcome): void {
	if (!message) return;
	if (outcome.servedModel && outcome.servedModel !== message.model) {
		message.upstreamModel = outcome.servedModel;
	}
	const cost = outcome.cost;
	if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
		// Fireworks reports one account charge for the turn, not a split. Keep it
		// additive for component-only aggregators, the way reported gateway costs are.
		message.usage.cost = { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost };
	}
}
