import { expect, it, vi } from "vitest";
import { isJsonObject } from "../src/json.js";
import type { ClientRequest } from "../src/mcp-store-choice.js";
import { checkOwnerAppAccess } from "../src/owner-app-access.js";
import { type AppChecks, recoverOwnerApp } from "../src/owner-app-recovery.js";
import { signingKey } from "../src/owner-app-steps.js";
import type { RelaySetupStore } from "../src/owner-relay-store.js";
import { ownerApp, ownerChecks, ownerTarget } from "./fixtures/owner-app.js";

const pairs = Object.entries(ownerApp);
function journey(mask: number) {
	const saved = new Map(pairs.filter((_, index) => mask & (1 << index)));
	const log: string[] = [];
	const written: string[] = [];
	const requested: string[] = [];
	const controller = new AbortController();
	const store: RelaySetupStore = {
		read: async (name) => saved.get(name),
		deposit: async (entries, signal, expected) => {
			signal.throwIfAborted();
			log.push("write");
			for (const [name, value] of entries) {
				if (saved.get(name) === value) continue;
				expect(saved.get(name)).toBe(expected?.get(name));
				saved.set(name, value);
				written.push(name);
			}
		},
	};
	const checks: AppChecks = {
		...ownerChecks,
		access: async (_client, _repo, _signal, display, options) => {
			await display("ABCD-EFGH");
			await options?.recheck?.("install");
			await options?.recheck?.("authorize");
			return "authorized";
		},
		verify: async (entries) => {
			log.push("verify");
			expect(
				entries.get(signingKey) === ownerApp.HOBO_CI_GITHUB_APP_PRIVATE_KEY,
			).toBe(true);
			return ownerChecks.verify();
		},
	};
	const request: ClientRequest = async (_, params) => {
		if (log.length > 32) throw new Error("Repeated prompt");
		for (const secret of [
			ownerApp.HOBO_CI_GITHUB_APP_CLIENT_SECRET,
			ownerApp.HOBO_CI_WEBHOOK_SECRET,
			"PRIVATE KEY-----",
		])
			expect(JSON.stringify(params).includes(secret)).toBe(false);
		const schema = params.requestedSchema;
		if (
			!isJsonObject(schema) ||
			!isJsonObject(schema.properties) ||
			!isJsonObject(params.recovery)
		)
			throw new Error("Unexpected form");
		log.push(String(params.recovery.heading));
		const content = new Map<string, string | boolean>();
		for (const name of Object.keys(schema.properties)) {
			if (name === "save") content.set("save", true);
			else {
				requested.push(name);
				content.set(name, pairs.find(([key]) => key === name)?.[1] ?? "");
			}
		}
		return { action: "accept", content: Object.fromEntries(content) };
	};
	const run = (rotation?: string, prompt = request) =>
		recoverOwnerApp(
			store,
			prompt,
			controller.signal,
			ownerTarget,
			checks,
			rotation,
		);
	return {
		saved,
		log,
		written,
		requested,
		controller,
		store,
		checks,
		request,
		run,
	};
}
it.each(Array.from({ length: 32 }, (_, index) => index))(
	"converges from saved credential mask %i and reopens without prompts",
	async (mask) => {
		const j = journey(mask);
		const missing = pairs
			.map(([name]) => name)
			.filter((name) => !j.saved.has(name));
		await j.run();
		expect(j.written.sort()).toEqual(missing.sort());
		expect(j.requested.sort()).toEqual(
			missing.filter((name) => !name.endsWith("_ID")).sort(),
		);
		if (missing.includes(signingKey))
			expect(j.log.slice(0, 3)).toEqual([
				"Authorize the GitHub App",
				"Install the GitHub App",
				"Grant repository access",
			]);
		if (missing.length)
			expect(j.log.indexOf("verify")).toBeLessThan(j.log.indexOf("write"));
		j.log.length = 0;
		await j.run();
		expect(j.log).toEqual(["verify"]);
	},
);
it("keeps saved credentials while the owner fixes the registered relay routes", async () => {
	const j = journey(31);
	j.checks.verify = vi
		.fn()
		.mockResolvedValueOnce({ problem: "configuration" })
		.mockImplementation(ownerChecks.verify);
	j.checks.lookup = async () => ({
		...(await ownerChecks.lookup()),
		ownerType: "Organization",
		ownerLogin: "example",
	});
	const prompt = vi.fn(j.request);
	await j.run(undefined, prompt);
	expect(prompt).toHaveBeenCalledOnce();
	expect(prompt.mock.calls[0]?.[1].recovery).toMatchObject({
		autocheck: false,
		links: [
			{
				href: "https://github.com/organizations/example/settings/apps/fixture-app",
			},
		],
		appUrls: {
			homepage: ownerTarget.origin,
			webhook: `${ownerTarget.origin}/ci/github/webhooks`,
			setup: `${ownerTarget.origin}/ci/app-registration/install-callback`,
			callbacks: [
				`${ownerTarget.origin}/ci/app-registration/oauth/callback`,
				`${ownerTarget.origin}/oauth/callback`,
			],
		},
	});
	expect(j.checks.verify).toHaveBeenCalledTimes(2);
	expect(j.requested).toEqual([]);
	expect(j.written).toEqual([]);
});
it("keeps a mismatched discovery out of the settings link", async () => {
	const j = journey(31);
	j.checks.verify = vi
		.fn()
		.mockResolvedValueOnce({ problem: "configuration" })
		.mockImplementation(ownerChecks.verify);
	j.checks.lookup = async () => ({
		...(await ownerChecks.lookup()),
		appId: "456",
		ownerType: "Organization",
		ownerLogin: "other",
	});
	const prompt = vi.fn(j.request);
	await j.run(undefined, prompt);
	expect(prompt.mock.calls[0]?.[1]).toMatchObject({
		message: expect.stringContaining("organization’s Developer settings"),
		recovery: { links: [{ href: "https://github.com/settings/apps" }] },
	});
	expect(j.written).toEqual([]);
});
it("rechecks hidden and mismatched registrations before offering access", async () => {
	const j = journey(0);
	const lookup = vi
		.fn<AppChecks["lookup"]>()
		.mockResolvedValueOnce({ problem: "registration" })
		.mockResolvedValueOnce({ problem: "visibility" })
		.mockResolvedValueOnce({
			problem: "homepage",
			ownerType: "Organization",
			ownerLogin: "team",
		})
		.mockImplementation(ownerChecks.lookup);
	j.checks.lookup = lookup;
	const prompts: unknown[] = [];
	await j.run(undefined, async (method, params) => {
		if (prompts.length < 3) {
			expect(j.written).toEqual([]);
			expect(j.requested).toEqual([]);
			prompts.push(params);
		}
		return j.request(method, params);
	});
	expect(lookup).toHaveBeenCalledTimes(4);
	expect(j.log.slice(0, 4)).toEqual([
		"Check the App registration",
		"Check registration access",
		"Correct the App homepage",
		"Authorize the GitHub App",
	]);
	expect(prompts[2]).toMatchObject({
		message: expect.stringContaining(ownerTarget.origin),
		recovery: {
			links: [
				{
					href: "https://github.com/organizations/team/settings/apps/fixture-app",
				},
			],
		},
	});
	expect(j.log.filter((event) => event === "write")).toHaveLength(1);
});

it("keeps signed verification available when a stored registration is private", async () => {
	const j = journey(31);
	j.saved.delete("HOBO_CI_WEBHOOK_SECRET");
	j.checks.lookup = async () => ({ problem: "registration" });
	await j.run();
	expect(j.requested).toEqual(["HOBO_CI_WEBHOOK_SECRET"]);
	expect(j.written).toEqual(j.requested);
	expect(j.log[0]).toBe("verify");
	expect(j.log).not.toContain("Authorize the GitHub App");
});
it("reconciles a lost acknowledgment without duplicate writes", async () => {
	const j = journey(0);
	const deposit = j.store.deposit;
	j.store.deposit = async (...args) => {
		await deposit(...args);
		throw new Error("lost");
	};
	await j.run();
	expect(j.log.filter((x) => x === "write")).toHaveLength(1);
});
it("requires a decision if readback contains a different secret", async () => {
	const j = journey(0);
	const deposit = j.store.deposit;
	j.store.deposit = async (...args) => {
		await deposit(...args);
		j.saved.set("HOBO_CI_WEBHOOK_SECRET", "z".repeat(32));
	};
	await expect(
		j.run(undefined, async (method, params) => {
			if (
				isJsonObject(params.recovery) &&
				params.recovery.heading === "Bitwarden entries changed"
			)
				return { action: "cancel" };
			return j.request(method, params);
		}),
	).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(j.log.filter((x) => x === "write")).toHaveLength(1);
});
it("retries transient checks without replacing keys", async () => {
	const j = journey(31);
	j.checks.verify = vi
		.fn()
		.mockResolvedValueOnce({ problem: "transient" })
		.mockImplementation(ownerChecks.verify);
	await j.run();
	expect(j.requested).toEqual([]);
	expect(j.written).toEqual([]);
});
it("replaces only an explicitly selected valid-looking secret", async () => {
	const j = journey(31);
	const name = "HOBO_CI_WEBHOOK_SECRET";
	j.saved.set(name, "z".repeat(32));
	await j.run(name);
	expect(j.written).toEqual([name]);
	expect(j.requested).toEqual([name]);
});
it("stops before committing on cancellation during verification", async () => {
	const j = journey(0);
	j.checks.verify = async () => {
		j.controller.abort();
		return ownerChecks.verify();
	};
	await expect(j.run()).rejects.toThrow();
	expect(j.saved.size).toBe(0);
});
it("resumes partial saves without recollecting accepted values", async () => {
	const j = journey(0);
	const deposit = j.store.deposit;
	j.store.deposit = async (...args) => {
		j.store.deposit = deposit;
		await deposit(new Map([...args[0]].slice(0, 3)), args[1]);
		throw new Error("partial");
	};
	await j.run();
	expect(j.written).toHaveLength(5);
	expect(j.requested).toHaveLength(3);
	expect(j.saved.size).toBe(5);
});
it("allows a new grant after expiry without a store restart", async () => {
	const j = journey(0);
	j.checks.access = vi
		.fn()
		.mockResolvedValueOnce("expired")
		.mockResolvedValueOnce("authorized");
	await j.run();
	expect(j.log[0]).toBe("GitHub code expired");
	expect(j.checks.access).toHaveBeenCalledTimes(2);
});

it("moves a disabled device flow to signing, retains the project and verifies before save", async () => {
	const j = journey(0);
	j.checks.access = vi.fn().mockResolvedValue("unsupported");
	await j.run();
	expect(j.checks.access).toHaveBeenCalledOnce();
	expect(j.log[0]).toBe("Verify with a signing key");
	expect(j.log.indexOf("verify")).toBeLessThan(j.log.indexOf("write"));
	expect(j.written).toHaveLength(5);
});
it.each(["init", "poll"])(
	"recovers from disabled Device Flow during %s without starting another grant",
	async (stage) => {
		const j = journey(0);
		const request = vi.fn(async () =>
			Response.json({ error: "device_flow_disabled" }, { status: 400 }),
		);
		if (stage === "poll")
			request.mockResolvedValueOnce(
				Response.json({
					device_code: "fixture",
					user_code: "ABCD-EFGH",
					verification_uri: "https://github.com/login/device",
					expires_in: 600,
				}),
			);
		j.checks.access = (client, repo, signal, display, options) =>
			checkOwnerAppAccess(client, repo, signal, display, {
				...options,
				request,
				sleep: async () => {},
			});
		await j.run();
		const count = stage === "poll" ? 2 : 1;
		expect(j.log[count - 1]).toBe("Verify with a signing key");
		await j.run(undefined, async () => {
			throw Error("Unnecessary prompt");
		});
		expect(request).toHaveBeenCalledTimes(count);
		expect(j.log.filter((x) => x === "write")).toHaveLength(1);
	},
);
it("rechecks the App identity after a configuration correction before starting a new grant", async () => {
	const j = journey(0);
	const lookup = vi.fn(ownerChecks.lookup);
	j.checks.lookup = lookup;
	j.checks.access = vi
		.fn()
		.mockResolvedValueOnce("configuration")
		.mockResolvedValue("authorized");
	await j.run();
	expect(lookup).toHaveBeenCalledTimes(2);
	expect(j.checks.access).toHaveBeenCalledTimes(2);
	expect(j.written).toHaveLength(5);
});
it("requests a device grant again only after the owner reports enabling it", async () => {
	const j = journey(0);
	j.checks.access = vi
		.fn()
		.mockResolvedValueOnce("unsupported")
		.mockResolvedValue("authorized");
	await j.run(undefined, async (method, p) => {
		if (isJsonObject(p.recovery) && p.recovery.alternative === "device")
			return { action: "accept", content: { ownerAccessMethod: "device" } };
		return j.request(method, p);
	});
	expect(j.checks.access).toHaveBeenCalledTimes(2);
	expect(j.written).toHaveLength(5);
});
it.each([
	"configuration",
	"expired",
	"transient",
	"install",
	"authorize",
	"suspended",
])(
	"offers signed verification after %s without automatic renewal",
	async (reason) => {
		const j = journey(0);
		j.checks.access = vi.fn().mockResolvedValue(reason);
		await j.run(undefined, async (method, p) => {
			if (isJsonObject(p.recovery) && p.recovery.alternative === "signed") {
				expect(p.recovery.autocheck).toBe(false);
				return { action: "accept", content: { ownerAccessMethod: "signed" } };
			}
			return j.request(method, p);
		});
		expect(j.checks.access).toHaveBeenCalledOnce();
		expect(j.log.indexOf("verify")).toBeLessThan(j.log.indexOf("write"));
	},
);
it.each(["denied", "unsupported", "cancel"])(
	"rejects an unoffered or mixed action and honors cancellation for %s",
	async (reason) => {
		const j = journey(0);
		j.checks.access = vi
			.fn()
			.mockResolvedValue(reason === "cancel" ? "unsupported" : reason);
		await expect(
			j.run(undefined, async () => {
				if (reason === "cancel") return { action: "cancel" };
				if (reason === "denied")
					return { action: "accept", content: { ownerAccessMethod: "signed" } };
				return {
					action: "accept",
					content: { ownerAccessMethod: "device", [signingKey]: "partial" },
				};
			}),
		).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
		expect(j.checks.access).toHaveBeenCalledOnce();
		expect(j.written).toHaveLength(0);
	},
);
it("keeps the signed route after GitHub rejects the first key", async () => {
	const j = journey(0);
	j.checks.access = vi.fn().mockResolvedValue("unsupported");
	j.checks.verify = vi
		.fn()
		.mockResolvedValueOnce({ problem: "key" })
		.mockImplementation(ownerChecks.verify);
	await j.run();
	expect(j.checks.access).toHaveBeenCalledOnce();
	expect(j.log.slice(0, 2)).toEqual([
		"Verify with a signing key",
		"Verify with a signing key",
	]);
	expect(j.log.filter((x) => x === "write")).toHaveLength(1);
});
it("turns a thrown network error into an explicit choice without replaying the request", async () => {
	const j = journey(0);
	const request = vi.fn(async () => {
		throw new Error("private transport detail");
	});
	j.checks.access = (client, repo, signal, display, options) =>
		checkOwnerAppAccess(client, repo, signal, display, { ...options, request });
	await j.run(undefined, async (method, p) => {
		expect(JSON.stringify(p)).not.toContain("private transport detail");
		if (isJsonObject(p.recovery) && p.recovery.alternative === "signed") {
			expect(p.recovery.submit).toBe("Request new code");
			expect(p.recovery.autocheck).toBe(false);
			expect(j.written).toHaveLength(0);
			return { action: "accept", content: { ownerAccessMethod: "signed" } };
		}
		return j.request(method, p);
	});
	expect(request).toHaveBeenCalledOnce();
	expect(j.written).toHaveLength(5);
});

it("keeps a transient installation retry inside the authorized wizard step", async () => {
	const j = journey(0);
	const access = vi.fn<typeof checkOwnerAppAccess>(
		async (_client, _repo, _signal, display, options) => {
			await display("ABCD-EFGH");
			await options?.recheck?.("transient");
			return "authorized";
		},
	);
	j.checks.access = access;
	await j.run(undefined, async (method, params) => {
		if (
			isJsonObject(params.recovery) &&
			params.recovery.heading === "GitHub is temporarily unavailable"
		) {
			expect(params.recovery).toMatchObject({
				submit: "Retry check",
				autocheck: false,
				links: [],
			});
			expect(params.message).toContain("current authorization");
			expect(j.written).toHaveLength(0);
		}
		return j.request(method, params);
	});
	expect(j.log).toContain("GitHub is temporarily unavailable");
	expect(access).toHaveBeenCalledOnce();
	expect(j.written).toHaveLength(5);
});
