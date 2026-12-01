import type { UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";

/** Fireworks control-plane root; the provider's own baseUrl is the inference path. */
const API_ROOT = "https://api.fireworks.ai/v1";

/**
 * Nexus plan usage, as `omp usage` wants it.
 *
 * Fireworks exposes the plan meter only through the undocumented
 * `nexusPlanUsage` route (`.../accounts/<acct>/users/<user>/nexusPlanUsage`),
 * which reports a used percentage for the plan period and for the rolling
 * five-hour window — never dollars or an absolute allowance. The account and
 * user ids are not part of the key, so they are looked up first; one key
 * belongs to one account, and the router only works on a Nexus account, so
 * the first account and its first user are the ones the key serves.
 *
 * `overageStatus: OVERAGE_STATUS_DISABLED` means turns pause at 100 %, so an
 * exhausted window is a hard stop rather than a bill.
 */
export const nexusUsageProvider: UsageProvider = {
	id: "fireworks-nexus",
	supports: params =>
		params.credential.type === "api_key" && typeof params.credential.apiKey === "string" && params.credential.apiKey.length > 0,
	retainLastGoodOnFailure: true,
	async fetchUsage(params, ctx) {
		const key = params.credential.apiKey;
		if (typeof key !== "string" || key.length === 0) return null;
		const root = apiRoot(params.baseUrl);
		const request = async (path: string): Promise<unknown> => {
			const response = await ctx.fetch(`${root}${path}`, {
				headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
				...(params.signal === undefined ? {} : { signal: params.signal }),
			});
			if (!response.ok) {
				ctx.logger?.warn("Nexus usage fetch failed", { path, status: response.status });
				return undefined;
			}
			try {
				return (await response.json()) as unknown;
			} catch {
				ctx.logger?.warn("Nexus usage fetch returned non-JSON", { path });
				return undefined;
			}
		};

		const accounts = await request("/accounts");
		const account = firstNamed(accounts, "accounts");
		if (account === undefined) return null;
		const users = await request(`/${account}/users`);
		const user = firstNamed(users, "users");
		if (user === undefined) return null;

		// The user resource is `accounts/<acct>/users/<user>`; the route takes the
		// bare user id, not the full resource name.
		const userId = lastSegment(user);
		if (userId === undefined || userId.length === 0) return null;
		const usagePath = `/${account}/users/${userId}/nexusPlanUsage`;
		const payload = await request(usagePath);
		if (payload === undefined) return null;

		const monthly = windowOf(payload, "monthly");
		const rolling = windowOf(payload, "rollingWindow");
		if (monthly === undefined && rolling === undefined) return null;

		const overageDisabled = stringAt(payload, "overageStatus") === "OVERAGE_STATUS_DISABLED";
		const limits: UsageReport["limits"] = [];
		if (rolling !== undefined) {
			limits.push(
				percentLimit({
					provider: params.provider,
					id: "fireworks-nexus:5h",
					label: "Nexus 5 Hour",
					windowId: "5h",
					windowLabel: "5 Hour",
					window: rolling,
				}),
			);
		}
		if (monthly !== undefined) {
			limits.push(
				percentLimit({
					provider: params.provider,
					id: "fireworks-nexus:period",
					label: "Nexus Plan Period",
					windowId: "period",
					windowLabel: "Plan period",
					window: monthly,
				}),
			);
		}

		return {
			provider: params.provider,
			fetchedAt: Date.now(),
			limits,
			metadata: {
				endpoint: `${root}${usagePath}`,
				accountId: account,
				...(overageDisabled ? { overage: "disabled" } : {}),
			},
			...(overageDisabled ? { notes: ["Overage is disabled: turns pause when a window reaches 100 %."] } : {}),
			raw: payload,
		};
	},
};

interface UsageWindow {
	/** Percentage of the window's included allowance already used. */
	usedPercent: number;
	startTime?: number;
	endTime?: number;
}

/**
 * The provider's baseUrl is the inference path; the plan meter sits on the same
 * host's `/v1` control plane, so a configured proxy keeps its origin.
 */
function apiRoot(baseUrl: string | undefined): string {
	if (baseUrl === undefined) return API_ROOT;
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	if (trimmed.length === 0) return API_ROOT;
	return trimmed.replace(/\/inference\/v1$/i, "/v1");
}

/** First `name` of a `{ <collection>: [{ name }] }` listing. */
function firstNamed(payload: unknown, collection: string): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const rows = (payload as Record<string, unknown>)[collection];
	if (!Array.isArray(rows)) return undefined;
	for (const row of rows) {
		const name = stringAt(row, "name");
		if (name !== undefined && name.length > 0) return name;
	}
	return undefined;
}

function lastSegment(resource: string): string | undefined {
	const parts = resource.split("/");
	return parts[parts.length - 1];
}

function windowOf(payload: unknown, key: string): UsageWindow | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const value = (payload as Record<string, unknown>)[key];
	if (typeof value !== "object" || value === null) return undefined;
	const used = (value as Record<string, unknown>).usedPercent;
	if (typeof used !== "number" || !Number.isFinite(used)) return undefined;
	const window: UsageWindow = { usedPercent: Math.max(0, used) };
	const start = timestampAt(value, "startTime");
	const end = timestampAt(value, "endTime");
	if (start !== undefined) window.startTime = start;
	if (end !== undefined) window.endTime = end;
	return window;
}

function percentLimit(args: {
	provider: string;
	id: string;
	label: string;
	windowId: string;
	windowLabel: string;
	window: UsageWindow;
}): UsageReport["limits"][number] {
	const usedFraction = Math.min(args.window.usedPercent / 100, 1);
	const window: NonNullable<UsageReport["limits"][number]["window"]> = {
		id: args.windowId,
		label: args.windowLabel,
	};
	const { startTime, endTime } = args.window;
	if (startTime !== undefined && endTime !== undefined && endTime > startTime) {
		window.durationMs = endTime - startTime;
	}
	if (endTime !== undefined) window.resetsAt = endTime;
	return {
		id: args.id,
		label: args.label,
		scope: { provider: args.provider, windowId: args.windowId, shared: true },
		window,
		amount: {
			unit: "percent",
			usedFraction,
			remainingFraction: Math.max(1 - usedFraction, 0),
		},
		status: usedFraction >= 1 ? "exhausted" : usedFraction >= 0.9 ? "warning" : "ok",
	};
}

function stringAt(value: unknown, key: string): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const field = (value as Record<string, unknown>)[key];
	return typeof field === "string" ? field : undefined;
}

function timestampAt(value: unknown, key: string): number | undefined {
	const raw = stringAt(value, key);
	if (raw === undefined) return undefined;
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) ? parsed : undefined;
}
