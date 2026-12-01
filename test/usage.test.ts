import { expect, test } from "bun:test";
import { nexusUsageProvider } from "../src/usage.ts";

const PLAN_USAGE = {
	monthly: { startTime: "2026-11-30T00:00:00Z", endTime: "2026-12-08T00:00:00Z", usedPercent: 4.488450665 },
	rollingWindow: { startTime: "2026-12-01T02:11:39Z", endTime: "2026-12-01T07:11:39Z", usedPercent: 2.1572915 },
	overageStatus: "OVERAGE_STATUS_DISABLED",
};

const ACCOUNTS = { accounts: [{ name: "accounts/ericjohnjuta-1w4myxq", email: "eric@example.test" }] };
const USERS = { users: [{ name: "accounts/ericjohnjuta-1w4myxq/users/ericjohnjuta-1w4myxq", role: "admin" }] };

function responder(routes: Record<string, unknown>): {
	calls: string[];
	fetch: (input: string | URL | Request) => Promise<Response>;
} {
	const calls: string[] = [];
	return {
		calls,
		fetch: async input => {
			const url = new URL(String(input));
			calls.push(url.pathname);
			const body = routes[url.pathname];
			if (body === undefined) return new Response("{}", { status: 404 });
			return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		},
	};
}

const params = (apiKey: string) => ({
	provider: "fireworks-nexus" as const,
	credential: { type: "api_key" as const, apiKey },
	baseUrl: "https://api.fireworks.ai/inference/v1",
});

const ctx = (fetch: (input: string | URL | Request) => Promise<Response>) => ({
	fetch: fetch as never,
});

test("reports both Nexus windows as percent used", async () => {
	const { fetch, calls } = responder({
		"/v1/accounts": ACCOUNTS,
		"/v1/accounts/ericjohnjuta-1w4myxq/users": USERS,
		"/v1/accounts/ericjohnjuta-1w4myxq/users/ericjohnjuta-1w4myxq/nexusPlanUsage": PLAN_USAGE,
	});
	const report = await nexusUsageProvider.fetchUsage(params("fw_test"), ctx(fetch));
	expect(report).not.toBeNull();
	expect(calls).toEqual([
		"/v1/accounts",
		"/v1/accounts/ericjohnjuta-1w4myxq/users",
		"/v1/accounts/ericjohnjuta-1w4myxq/users/ericjohnjuta-1w4myxq/nexusPlanUsage",
	]);
	const [fiveHour, period] = report!.limits;
	expect(fiveHour?.id).toBe("fireworks-nexus:5h");
	expect(fiveHour?.amount.usedFraction).toBeCloseTo(0.021572915, 9);
	expect(fiveHour?.window?.durationMs).toBe(18_000_000);
	expect(fiveHour?.window?.resetsAt).toBe(Date.parse("2026-12-01T07:11:39Z"));
	expect(fiveHour?.status).toBe("ok");
	expect(period?.id).toBe("fireworks-nexus:period");
	expect(period?.amount.remainingFraction).toBeCloseTo(0.9551155, 6);
	expect(report!.metadata?.accountId).toBe("accounts/ericjohnjuta-1w4myxq");
});

test("keeps the usage host when the caller passes a bare API root", async () => {
	const { fetch } = responder({
		"/v1/accounts": ACCOUNTS,
		"/v1/accounts/ericjohnjuta-1w4myxq/users": USERS,
		"/v1/accounts/ericjohnjuta-1w4myxq/users/ericjohnjuta-1w4myxq/nexusPlanUsage": PLAN_USAGE,
	});
	const report = await nexusUsageProvider.fetchUsage(
		{ ...params("fw_test"), baseUrl: "https://api.fireworks.ai/v1" },
		ctx(fetch),
	);
	expect(report?.limits).toHaveLength(2);
});

test("marks a fully used window as exhausted", async () => {
	const { fetch } = responder({
		"/v1/accounts": ACCOUNTS,
		"/v1/accounts/ericjohnjuta-1w4myxq/users": USERS,
		"/v1/accounts/ericjohnjuta-1w4myxq/users/ericjohnjuta-1w4myxq/nexusPlanUsage": {
			monthly: { usedPercent: 12 },
			rollingWindow: { usedPercent: 100 },
			overageStatus: "OVERAGE_STATUS_DISABLED",
		},
	});
	const report = await nexusUsageProvider.fetchUsage(params("fw_test"), ctx(fetch));
	expect(report?.limits[0]?.status).toBe("exhausted");
	expect(report?.limits[0]?.amount.remainingFraction).toBe(0);
});

test("returns null when the plan meter is unavailable", async () => {
	const { fetch } = responder({ "/v1/accounts": ACCOUNTS, "/v1/accounts/ericjohnjuta-1w4myxq/users": USERS });
	expect(await nexusUsageProvider.fetchUsage(params("fw_test"), ctx(fetch))).toBeNull();
	expect(await nexusUsageProvider.fetchUsage(params(""), ctx(fetch))).toBeNull();
});
