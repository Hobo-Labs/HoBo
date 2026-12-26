import { expect, it } from "vitest";
import {
	checkOwnerAppAccess,
	type InstallationRecheck,
} from "../src/owner-app-access.js";

const device = {
	device_code: "fixture-device",
	user_code: "ABCD-EFGH",
	verification_uri: "https://github.com/login/device",
	expires_in: 900,
	interval: 5,
};
const approval = { access_token: "fixture-access", token_type: "bearer" };
const installation = {
	account: { login: "acme" },
	id: 5,
	suspended_at: null,
	client_id: "fixture-app",
};
const installed = { total_count: 1, installations: [installation] };
const linked = { total_count: 1, repositories: [{ full_name: "Acme/Relay" }] };
function ceremony(responses: Response[]) {
	const requests: { url: string; init: RequestInit }[] = [];
	const waits: number[] = [];
	const shown: string[] = [];
	const controller = new AbortController();
	let time = 0;
	async function run(
		onCode?: () => void,
		recheck?: (state: InstallationRecheck) => Promise<void>,
	) {
		return checkOwnerAppAccess(
			"fixture-app",
			"acme/relay",
			controller.signal,
			async (code) => {
				shown.push(code);
				onCode?.();
			},
			{
				...(recheck && { recheck }),
				request: async (url, init) => {
					requests.push({ url, init });
					const response = responses.shift();
					if (!response) throw Error();
					return response;
				},
				now: () => time,
				sleep: async (ms) => {
					waits.push(ms);
					time += ms;
				},
			},
		);
	}
	return { run, requests, waits, shown, controller };
}
it("only accepts an authorized installation with access to the target repository", async () => {
	const { run, shown, waits, requests } = ceremony(
		[
			device,
			{ error: "authorization_pending" },
			{ error: "slow_down", interval: 14 },
			approval,
			installed,
			linked,
		].map((row) => Response.json(row)),
	);
	expect(await run()).toBe("authorized");
	expect(shown).toEqual(["ABCD-EFGH"]);
	expect(waits).toEqual([5000, 5000, 14000]);
	expect(requests.map(({ url }) => url)).toEqual([
		"https://github.com/login/device/code",
		...Array(3).fill("https://github.com/login/oauth/access_token"),
		"https://api.github.com/user/installations?per_page=100&page=1",
		"https://api.github.com/user/installations/5/repositories?per_page=100&page=1",
	]);
	for (const { url, init } of requests) {
		expect(init.redirect).toBe("error");
		expect(init.cache).toBe("no-store");
		const api = url.startsWith("https://api.github.com/");
		expect(init.method).toBe(api ? "GET" : "POST");
		expect(new Headers(init.headers).get("authorization")).toBe(
			api ? "Bearer fixture-access" : null,
		);
	}
});
it.each([
	["access_denied", "denied"],
	["expired_token", "expired"],
	["device_flow_disabled", "unsupported"],
	["incorrect_device_code", "expired"],
	["incorrect_client_credentials", "configuration"],
	["redirect_uri_mismatch", "configuration"],
	["unsupported_grant_type", "configuration"],
	["invalid_grant_type", "configuration"],
])("reports %s without using a rejected grant", async (error, status) => {
	const { run, requests } = ceremony([
		Response.json(device),
		Response.json({ error }),
	]);
	expect(await run()).toBe(status);
	expect(requests).toHaveLength(2);
	const init = ceremony([Response.json({ error }, { status: 400 })]);
	expect(await init.run()).toBe(status);
	expect(init.shown).toEqual([]);
});
it("distinguishes an absent installation from missing repository authorization", async () => {
	const probe = (...responses: Response[]) =>
		ceremony([
			Response.json(device),
			Response.json(approval),
			...responses,
		]).run();
	expect(
		await probe(Response.json({ total_count: 0, installations: [] })),
	).toBe("install");
	expect(
		await probe(
			Response.json(installed),
			Response.json({ total_count: 0, repositories: [] }),
		),
	).toBe("authorize");
	expect(
		await probe(
			Response.json({
				...installed,
				installations: [{ ...installation, suspended_at: "2026-01-01" }],
			}),
		),
	).toBe("suspended");
	expect(await probe(new Response(null, { status: 403 }))).toBe("authorize");
	expect(
		await probe(
			new Response(null, { status: 403, headers: { "retry-after": "60" } }),
		),
	).toBe("transient");
	expect(
		await probe(
			new Response(null, {
				status: 403,
				headers: { "x-github-sso": "required" },
			}),
		),
	).toBe("authorize");
	expect(await probe(new Response(null, { status: 503 }))).toBe("transient");
	expect(await probe(Response.json({ ...installed, installations: [] }))).toBe(
		"transient",
	);
});
it("follows bounded numbered pages, never link headers", async () => {
	const page = {
		total_count: 101,
		repositories: Array(100).fill({ full_name: "acme/other" }),
	};
	const { requests, run } = ceremony([
		Response.json(device),
		Response.json(approval),
		Response.json(installed),
		Response.json(page, {
			headers: { link: '<https://other.invalid>; rel="next"' },
		}),
		Response.json({ ...linked, total_count: 101 }),
	]);
	expect(await run()).toBe("authorized");
	expect(requests.at(-1)?.url).toBe(
		"https://api.github.com/user/installations/5/repositories?per_page=100&page=2",
	);
});
it("rejects foreign verification links and disabled grants without showing codes", async () => {
	const invalid = ceremony([
		Response.json({ ...device, verification_uri: "https://other.invalid/" }),
	]);
	expect(await invalid.run()).toBe("transient");
	expect(invalid.shown).toEqual([]);
	const disabled = ceremony([
		Response.json({ error: "device_flow_disabled" }, { status: 400 }),
	]);
	expect(await disabled.run()).toBe("unsupported");
	expect(disabled.shown).toEqual([]);
});
function throttle(headers: Record<string, string> = {}, status = 429) {
	return new Response("", { status, headers });
}
it("keeps one device code through rate limits and respects both GitHub clocks", async () => {
	const flow = ceremony([
		Response.json(device),
		throttle({ "retry-after": "12" }),
		Response.json({ error: "authorization_pending" }),
		throttle(
			{
				"retry-after": new Date(38000).toUTCString(),
				"x-ratelimit-remaining": "0",
				"x-ratelimit-reset": "42",
			},
			403,
		),
		Response.json(approval),
		Response.json(installed),
		Response.json(linked),
	]);
	expect(await flow.run()).toBe("authorized");
	expect(flow.shown).toEqual([device.user_code]);
	expect(flow.waits).toEqual([5000, 12000, 5000, 20000]);
	expect(
		new Set(flow.requests.slice(1, 5).map((r) => String(r.init.body))).size,
	).toBe(1);
});
it("bounds throttling across pending responses and preserves slow_down", async () => {
	const flow = ceremony([
		Response.json(device),
		Response.json({ error: "slow_down", interval: 18 }),
		throttle({ "retry-after": "1" }),
		Response.json({ error: "authorization_pending" }),
		throttle({ "retry-after": "5" }),
		throttle(),
	]);
	expect(await flow.run()).toBe("transient");
	expect(flow.waits).toEqual([5000, 18000, 18000, 18000, 18000]);
	expect(flow.requests).toHaveLength(6);
});
it.each([
	[throttle({ "retry-after": "895" }), "expired"],
	[throttle({ "retry-after": "broken" }), "transient"],
	[throttle({}, 403), "transient"],
	[
		Response.json(
			{ error: "access_denied" },
			{ status: 403, headers: { "retry-after": "10" } },
		),
		"denied",
	],
	[Response.json({ error: "expired_token" }, { status: 429 }), "expired"],
	[throttle({ "retry-after": "1" }, 503), "transient"],
] as const)(
	"does not replay an unsafe or expired poll",
	async (response, outcome) => {
		const flow = ceremony([Response.json(device), response]);
		expect(await flow.run()).toBe(outcome);
		expect(flow.requests).toHaveLength(2);
	},
);
it("does not poll after expiry or cancellation", async () => {
	const expired = ceremony([Response.json({ ...device, expires_in: 5 })]);
	expect(await expired.run()).toBe("expired");
	expect(expired.requests).toHaveLength(1);
	const cancelled = ceremony([Response.json(device)]);
	await expect(
		cancelled.run(() => cancelled.controller.abort()),
	).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(cancelled.requests).toHaveLength(1);
});
it("retains authorization while the owner installs and then grants the repository", async () => {
	const steps: string[] = [];
	const { run, shown, requests } = ceremony(
		[
			device,
			approval,
			{ total_count: 0, installations: [] },
			installed,
			{ total_count: 0, repositories: [] },
			installed,
			linked,
		].map((row) => Response.json(row)),
	);
	expect(
		await run(undefined, async (state) => {
			steps.push(state);
		}),
	).toBe("authorized");
	expect(steps).toEqual(["install", "authorize"]);
	expect(shown).toHaveLength(1);
	expect(requests.filter((call) => call.init.method === "POST")).toHaveLength(
		2,
	);
});
it("bounds rechecks and stops immediately on cancellation or revoked access", async () => {
	const missing = { total_count: 0, installations: [] };
	const repeated = ceremony(
		[device, approval, ...Array(5).fill(missing)].map((row) =>
			Response.json(row),
		),
	);
	expect(await repeated.run(undefined, async () => undefined)).toBe("install");
	expect(repeated.requests).toHaveLength(7);
	const cancelled = ceremony(
		[device, approval, missing].map((row) => Response.json(row)),
	);
	await expect(
		cancelled.run(undefined, async () => cancelled.controller.abort()),
	).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(cancelled.requests).toHaveLength(3);
	const expired = ceremony([
		Response.json(device),
		Response.json(approval),
		new Response(null, { status: 401 }),
	]);
	expect(await expired.run(undefined, async () => undefined)).toBe("expired");
	expect(expired.requests).toHaveLength(3);
});

it("rechecks temporary GitHub outages with the existing approval", async () => {
	const session = ceremony([
		Response.json(device),
		Response.json(approval),
		Response.json(installed),
		new Response(null, { status: 503 }),
		new Response(null, { status: 429 }),
		Response.json(installed),
		Response.json(linked),
	]);
	const steps: string[] = [];
	expect(
		await session.run(undefined, async (state) => {
			steps.push(state);
		}),
	).toBe("authorized");
	expect(steps).toEqual(["transient", "transient"]);
	expect(session.shown).toEqual([device.user_code]);
	expect(session.requests.filter((r) => r.init.method === "POST")).toHaveLength(
		2,
	);
	for (const { init } of session.requests.slice(2))
		expect(new Headers(init.headers).get("authorization")).toBe(
			"Bearer fixture-access",
		);
});

it("bounds failed installation reads on the same grant and honors cancellation", async () => {
	const offline = () =>
		ceremony([Response.json(device), Response.json(approval)]);
	const session = offline();
	const steps: string[] = [];
	expect(
		await session.run(undefined, async (state) => {
			steps.push(state);
		}),
	).toBe("transient");
	expect(steps).toEqual(Array(4).fill("transient"));
	expect(session.requests).toHaveLength(7);
	const cancelled = offline();
	await expect(
		cancelled.run(undefined, async () => cancelled.controller.abort()),
	).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(cancelled.requests).toHaveLength(3);
});
