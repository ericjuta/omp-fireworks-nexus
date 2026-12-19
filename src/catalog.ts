import { readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import snapshot from "./models.json";
const dir = join(homedir(), ".cache", "omp-fireworks-nexus");
const file = join(dir, "coding.json");
export function parseCatalog(data: unknown) {
	if (!Array.isArray(data)) throw Error("Missing Nexus catalog");
	const models = new Map<string, { id: string; contextWindow: number; image: boolean }>();
	for (const row of data) {
		if (
			!/^accounts\/fireworks\/models\/[a-z0-9][a-z0-9.-]{0,96}$/.test(row?.id) ||
			!["standard", "fast", "ultrafast"].includes(row.serverless_mode) ||
			!Number.isSafeInteger(row.context_length) ||
			row.context_length < 4096 ||
			!Array.isArray(row.input_modalities) ||
			!row.input_modalities.includes("text")
		)
			continue;
		const id =
			row.id.split("/").pop() + (row.serverless_mode === "standard" ? "" : "-" + row.serverless_mode);
		if (!["auto", "firerouter", "nexus"].includes(id))
			models.set(id, {
				id,
				contextWindow: row.context_length,
				image: row.input_modalities.includes("image"),
			});
	}
	if (!models.size) throw Error("No supported Nexus models");
	return [...models.values()];
}
export function catalog() {
	let rows: unknown = snapshot;
	try {
		const cached = JSON.parse(readFileSync(file, "utf8"));
		parseCatalog(cached);
		rows = cached;
	} catch {}
	return [{ id: "auto", contextWindow: 1048576, image: true }, ...parseCatalog(rows)];
}
export async function refresh(key: string) {
	if (!key) throw Error("Missing Nexus credential");
	const response = await fetch("https://api.fireworks.ai/v1/serverless/models?use_cases=coding", {
		headers: { Authorization: `Bearer ${key}` },
		redirect: "error",
		signal: AbortSignal.timeout(8000),
	});
	if (!response.ok) throw Error("Catalog unavailable");
	const { data } = (await response.json()) as { data: typeof snapshot };
	const n = parseCatalog(data).length;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const temp = file + "." + crypto.randomUUID();
	writeFileSync(
		temp,
		JSON.stringify(
			data.map(({ id, serverless_mode, context_length, input_modalities }) => ({
				id,
				serverless_mode,
				context_length,
				input_modalities,
			})),
		),
		{ mode: 0o600, flag: "wx" },
	);
	renameSync(temp, file);
	return n;
}
export function matches(id: string, served?: string) {
	return id === "auto" || served?.replace(/^accounts\/fireworks\/models\//, "") === id;
}
