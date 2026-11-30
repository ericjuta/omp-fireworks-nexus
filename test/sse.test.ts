import { expect, test } from "bun:test";
import { tapNexusEvents, type NexusOutcome } from "../src/sse.ts";

function sseResponse(frames: string[]): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const frame of frames) controller.enqueue(encoder.encode(frame));
			controller.close();
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const fw = (model: string, cost?: number) =>
	`data: ${JSON.stringify({ model, choices: [{ delta: { content: "x" } }], usage: cost === undefined ? undefined : { cost } })}\n\n`;

test("reads the served model and the latest reported cost from an SSE stream", async () => {
	const outcome: NexusOutcome = {};
	const fetch = async () => sseResponse([fw("glm-5p3-flash"), fw("deepseek-v4p1-flash-1017-ultrafast", 0.0004), "data: [DONE]\n\n"]);
	const response = await tapNexusEvents(outcome, fetch)("https://fireworks.test", { method: "POST" });
	// The consumer still receives every byte the provider sent.
	const text = await response.text();
	expect(text).toContain("[DONE]");
	expect(outcome).toEqual({ servedModel: "deepseek-v4p1-flash-1017-ultrafast", cost: 0.0004 });
});

test("recovers a frame split across chunks", async () => {
	const outcome: NexusOutcome = {};
	const payload = fw("glm-5p3-flash", 0.00001);
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			// Split mid-line, the way SSE framing often arrives.
			controller.enqueue(encoder.encode(payload.slice(0, 20)));
			controller.enqueue(encoder.encode(payload.slice(20)));
			controller.close();
		},
	});
	const fetch = async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
	await (await tapNexusEvents(outcome, fetch)("https://fireworks.test", {})).text();
	expect(outcome.servedModel).toBe("glm-5p3-flash");
	expect(outcome.cost).toBe(0.00001);
});

test("reads a non-streaming JSON completion", async () => {
	const outcome: NexusOutcome = {};
	const body = JSON.stringify({ model: "glm-5p3-flash", usage: { cost: 0.0000101 } });
	const fetch = async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } });
	await (await tapNexusEvents(outcome, fetch)("https://fireworks.test", {})).text();
	expect(outcome).toEqual({ servedModel: "glm-5p3-flash", cost: 0.0000101 });
});

test("ignores an error response and malformed frames", async () => {
	const outcome: NexusOutcome = {};
	const fetch = async () => sseResponse(["data: not json\n\n", 'data: {"model":""}\n\n']);
	await (await tapNexusEvents(outcome, fetch)("https://fireworks.test", {})).text();
	expect(outcome).toEqual({});
	const failed = async () => new Response(null, { status: 403 });
	expect((await tapNexusEvents(outcome, failed)("https://fireworks.test", {})).status).toBe(403);
});
