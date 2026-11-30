import { expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { createGzipCompressor } from "../src/compression.ts";

const BODY = JSON.stringify({
	messages: Array.from({ length: 200 }, (_, i) => ({ role: "user", content: `turn ${i}` })),
});
const JSON_INIT = { method: "POST", headers: { "Content-Type": "application/json" }, body: BODY };

interface Seen {
	encoding: string | null;
	body: unknown;
}

function recorder(statuses: (encoding: string | null) => number) {
	const seen: Seen[] = [];
	const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
		const encoding = new Headers(init?.headers).get("Content-Encoding");
		seen.push({ encoding, body: init?.body });
		return new Response(null, { status: statuses(encoding) });
	};
	return { seen, fetch };
}

test("sends a gzip body that inflates to the original JSON", async () => {
	const { seen, fetch } = recorder(() => 200);
	await createGzipCompressor()(fetch)("https://fireworks.test/v1/chat/completions", JSON_INIT);
	expect(seen).toHaveLength(1);
	expect(seen[0]?.encoding).toBe("gzip");
	expect(gunzipSync(seen[0]?.body as Uint8Array).toString()).toBe(BODY);
});

test("replays plain on 400 and stops compressing", async () => {
	const { seen, fetch } = recorder((encoding) => (encoding ? 400 : 200));
	const send = createGzipCompressor()(fetch);
	const first = await send("https://fireworks.test/v1/chat/completions", JSON_INIT);
	await send("https://fireworks.test/v1/chat/completions", JSON_INIT);
	expect(first.status).toBe(200);
	expect(seen.map((s) => s.encoding)).toEqual(["gzip", null, null]);
	expect(seen[1]?.body).toBe(BODY);
});

test("stops compressing once the plain replay is not itself a body refusal", async () => {
	// gzip is refused with 400 and the plain resend then fails with 500, so the
	// encoding is not what the first answer rejected; later turns go plain.
	const { seen, fetch } = recorder((encoding) => (encoding ? 400 : 500));
	const send = createGzipCompressor()(fetch);
	await send("https://fireworks.test/v1/chat/completions", JSON_INIT);
	await send("https://fireworks.test/v1/chat/completions", JSON_INIT);
	expect(seen.map((s) => s.encoding)).toEqual(["gzip", null, null]);
});

test("does not replay a non-encoding failure", async () => {
	const { seen, fetch } = recorder(() => 429);
	const response = await createGzipCompressor()(fetch)("https://fireworks.test/v1/chat/completions", JSON_INIT);
	expect(response.status).toBe(429);
	expect(seen).toHaveLength(1);
});

test("leaves small and non-JSON bodies alone", async () => {
	const { seen, fetch } = recorder(() => 200);
	const send = createGzipCompressor()(fetch);
	await send("https://fireworks.test/x", { ...JSON_INIT, body: "{}" });
	await send("https://fireworks.test/x", { method: "POST", headers: { "Content-Type": "text/plain" }, body: BODY });
	expect(seen.map((s) => s.encoding)).toEqual([null, null]);
});
