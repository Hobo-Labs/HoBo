import { expect, it, vi } from "vitest";
import { isJsonObject } from "../src/json.js";
import type { ClientRequest } from "../src/mcp-store-choice.js";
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
