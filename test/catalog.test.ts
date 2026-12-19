import { test, expect } from "bun:test";
import { parseCatalog, matches } from "../src/catalog.ts";
import rows from "../src/models.json";
test("pinned tiers do not alias Auto or each other", () => {
	const id = "deepseek-v4p1-flash-1214";
	const fast = id + "-ultrafast";
	const ids = parseCatalog(rows).map((m) => m.id);
	expect(ids).toContain(id);
	expect(ids).toContain(fast);
	expect(matches(id, fast)).toBeFalse();
	expect(matches(id)).toBeFalse();
	expect(matches(id, "auto")).toBeFalse();
	expect(matches(id, "accounts/fireworks/models/" + id)).toBeTrue();
	expect(matches("auto", fast)).toBeTrue();
	expect(() => parseCatalog([])).toThrow();
});
