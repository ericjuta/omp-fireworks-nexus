import { promisify } from "node:util";
import { gzip } from "node:zlib";

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// libuv's threadpool keeps the TUI responsive while a transcript is compressed.
const gzipAsync = promisify(gzip);

// Below one TCP segment the header and the inflate cost more than they save.
const MIN_BODY_BYTES = 1024;

/**
 * Fireworks inflates gzip request bodies and rejects brotli and zstd with
 * `400 Unable to parse request body as JSON`. A 400 or 415 is replayed once
 * uncompressed and compression is then switched off for the process.
 */
export function createGzipCompressor(): (fetch: Fetch | undefined) => Fetch {
	let disabled = false;

	return (fetch) => async (input, init) => {
		const send = fetch ?? globalThis.fetch;
		const body = compressibleBody(init);
		if (disabled || body === undefined || init === undefined) return send(input, init);

		const encoded = await gzipAsync(body, { level: 6 });
		if (encoded.length >= body.length) return send(input, init);

		const response = await send(input, withEncoding(init, encoded));
		if (response.status !== 400 && response.status !== 415) return response;
		await response.body?.cancel();
		// A plain body refused the same way says nothing about the encoding.
		const plain = await send(input, init);
		if (plain.status !== 400 && plain.status !== 415) disabled = true;
		return plain;
	};
}

function compressibleBody(init: RequestInit | undefined): Buffer | undefined {
	// The OpenAI wire client serializes JSON bodies to strings; anything else is left alone.
	if (typeof init?.body !== "string") return undefined;
	const headers = new Headers(init.headers);
	if (headers.has("Content-Encoding")) return undefined;
	if (!headers.get("Content-Type")?.startsWith("application/json")) return undefined;
	const body = Buffer.from(init.body);
	return body.length >= MIN_BODY_BYTES ? body : undefined;
}

function withEncoding(init: RequestInit, body: Buffer): RequestInit {
	const headers = new Headers(init.headers);
	headers.set("Content-Encoding", "gzip");
	// fetch derives the length from the new body; a stale one would truncate it.
	headers.delete("Content-Length");
	return { ...init, headers, body: new Uint8Array(body) };
}
