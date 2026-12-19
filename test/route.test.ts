import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import fireworksNexus from "../index.ts";

function setup() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	fireworksNexus({
		registerProvider() {},
		on(name: string, handler: (event: unknown, ctx: unknown) => void) { handlers.set(name, handler); },
	} as unknown as ExtensionAPI);
	const statuses: (string | undefined)[] = [];
	const notices: string[] = [];
	const ctx = { hasUI: true, ui: {
		setStatus(_: string, text?: string) { statuses.push(text); },
		notify(text: string) { notices.push(text); },
	} };
	function send(upstreamModel?: string, overrides = {}) {
		handlers.get("message_end")!({ message: {
			role: "assistant", provider: "fireworks-nexus", model: "auto", upstreamModel, ...overrides,
		} }, ctx);
	}
	return { send, statuses, notices, ctx, reset: () => handlers.get("session_switch")!({}, ctx) };
}

test("route survives tool and user messages; only switches notify", () => {
	const { send, statuses, notices } = setup();
	send("glm-5p3-flash");
	send(undefined, { role: "toolResult" });
	send(undefined, { role: "user" });
	expect(statuses).toEqual(["Nexus Auto → GLM 5.3 Flash"]);
	send("deepseek-v4p1-flash-1017-ultrafast");
	send("deepseek-v4p1-flash-1017-ultrafast");
	expect(statuses.at(-1)).toBe("Nexus Auto → DeepSeek V4.1 Flash");
	expect(notices).toEqual(["Nexus switched: GLM 5.3 Flash → DeepSeek V4.1 Flash"]);
});

test("reset stale routes and avoid headless or unsafe output", () => {
	const { send, statuses, notices, reset, ctx } = setup();
	send("other", { model: "firerouter" });
	reset();
	send("new");
	send("wrong", { provider: "elsewhere" });
	send("bad\x1b[2J");
	send();
	ctx.hasUI = false;
	send("hidden");
	expect(statuses).toEqual(["Nexus FireRouter → other", undefined, "Nexus Auto → new", undefined, undefined, undefined]);
	expect(notices).toEqual([]);
});
