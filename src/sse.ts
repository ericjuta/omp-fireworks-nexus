type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** What the router reported about one turn, read from the response body. */
export interface NexusOutcome {
	/** Backend a router alias picked, e.g. `deepseek-v4p1-flash-1017-ultrafast`. */
	servedModel?: string;
	/** Fireworks' own account charge for the turn, in USD. */
	cost?: number;
}

/**
 * Fireworks names the served backend and the real per-turn charge only in the
 * response body — never a header — and the OpenAI wire adapter drops the
 * chunk `model` field. This wrapper tees a streaming (SSE) or JSON response,
 * reads those two fields out of it while it passes through, and hands the
 * caller an equivalent response.
 */
export function tapNexusEvents(outcome: NexusOutcome, fetch: Fetch | undefined): Fetch {
	return async (input, init) => {
		const send = fetch ?? globalThis.fetch;
		const response = await send(input, init);
		if (!response.ok || response.body === null) return response;
		const contentType = response.headers.get("content-type") ?? "";
		if (contentType.includes("text/event-stream")) return tapSse(response, outcome);
		if (contentType.includes("application/json")) return tapJson(response, outcome);
		return response;
	};
}

function tapSse(response: Response, outcome: NexusOutcome): Response {
	const body = response.body;
	if (body === null) return response;
	const decoder = new TextDecoder();
	// Re-chunked bytes may split a line, so a partial line is held until its newline.
	let pending = "";
	const consume = (line: string) => {
		if (!line.startsWith("data:")) return;
		const payload = line.slice(5).trim();
		if (payload.length === 0 || payload === "[DONE]") return;
		readOutcome(payload, outcome);
	};
	const transform = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			const text = decoder.decode(chunk, { stream: true });
			pending += text;
			const lines = pending.split("\n");
			pending = lines.pop() ?? "";
			// The tap must never delay or drop a byte the consumer needs.
			for (const line of lines) consume(line);
			controller.enqueue(chunk);
		},
		flush() {
			const tail = pending + decoder.decode();
			if (tail.length > 0) consume(tail);
		},
	});
	return new Response(body.pipeThrough(transform), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

function tapJson(response: Response, outcome: NexusOutcome): Response {
	const body = response.body;
	if (body === null) return response;
	const decoder = new TextDecoder();
	let text = "";
	const transform = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			text += decoder.decode(chunk, { stream: true });
			controller.enqueue(chunk);
		},
		flush() {
			readOutcome(text + decoder.decode(), outcome);
		},
	});
	return new Response(body.pipeThrough(transform), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/** Read `model` and `usage.cost` out of one JSON payload, ignoring parse failures. */
function readOutcome(payload: string, outcome: NexusOutcome): void {
	// Cheap pre-check: most SSE frames carry neither field.
	if (!payload.includes('"model"') && !payload.includes('"usage"')) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(payload);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null) return;
	const record = parsed as Record<string, unknown>;
	if (typeof record.model === "string" && record.model.length > 0) {
		outcome.servedModel = record.model;
	}
	const usage = record.usage;
	if (typeof usage === "object" && usage !== null) {
		const cost = (usage as Record<string, unknown>).cost;
		if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) outcome.cost = cost;
	}
}
