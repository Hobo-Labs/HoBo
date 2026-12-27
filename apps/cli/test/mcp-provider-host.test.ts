import { expect, it, vi } from "vitest";
import {
	type ProviderOffer,
	type ProviderTarget,
	selectProviders,
	withProviderHost,
} from "../src/mcp-provider-host.js";

const target: ProviderTarget = {
	provider: "vercel",
	project: "hobo-ci",
	repository: "Hobo-Labs/HoBo",
	environment: "production",
	operation: "check",
};
const identity = {
	...target,
	team: "team_example",
	projectId: "prj_example",
	account: "owner",
	revision: "grant1",
};
const offer = (): ProviderOffer => ({
	kind: "github",
	name: "git",
	source: "mcp",
	probe: vi.fn(async () => identity),
	bind: vi.fn(async () => ({
		kind: "github" as const,
		check: async () => true,
	})),
});
function scenario(items: ProviderOffer[], answers: string[], scope = target) {
	const request = vi.fn(async () => ({
		action: "accept",
		content: { choice: answers.shift() ?? "" },
	}));
	return withProviderHost(
		{ projectDir: process.cwd(), discover: async () => items },
		request,
		undefined,
		() => selectProviders(process.cwd(), scope),
	);
}
it("uses native setup without discovery or for an unregistered provider", async () => {
	expect(await selectProviders(process.cwd(), target)).toEqual({});
	expect(await scenario([], [])).toEqual({});
});
it("does not inspect a candidate until selected", async () => {
	const item = offer();
	expect(await scenario([item], ["native"])).toEqual({});
	expect(item.probe).not.toHaveBeenCalled();
});
it("requires permission to use a verified account", async () => {
	const item = offer();
	expect(await scenario([item], ["git", "no"])).toMatchObject({
		code: "HOBO_PROVIDER_DECLINED",
	});
	expect(item.bind).not.toHaveBeenCalled();
});
it("rejects target drift and never discloses errors", async () => {
	for (const probe of [
		async () => ({ ...identity, repository: "other/repo" }),
		async () => {
			throw Error("secret");
		},
	]) {
		const item = { ...offer(), probe };
		const result = await scenario([item], ["git", "allow"]);
		expect(result).toHaveProperty("code");
		expect(JSON.stringify(result)).not.toContain("secret");
		expect(item.bind).not.toHaveBeenCalled();
	}
});
it("checks an approved GitHub capability without requiring a hosting connector", async () => {
	const item = offer();
	expect(await scenario([item], ["git", "allow"])).toHaveProperty("github");
	expect(item.bind).toHaveBeenCalledOnce();
});

it("filters unrelated registrations and checks a token against the scoped team and project", async () => {
	const { registeredProviders, vercelCredentialOffer } = await import(
		"../src/mcp-provider-registry.js"
	);
	const { prebuiltVercel } = await import("./support/prebuilt-vercel.js");
	const api = prebuiltVercel();
	const resolve = vi.fn(async () => ({ token: "test-only-token" }));
	const item = vercelCredentialOffer({
		name: "token",
		team: "team_hobo",
		projectId: "prj_relay",
		account: "owner",
		credentials: { resolve },
		revision: () => "rev1",
		fetch: api.fetch,
	});
	const host = registeredProviders(process.cwd(), [{ offer: item, target }]);
	const signal = new AbortController().signal;
	for (const other of [
		{ provider: "local" },
		{ project: "other" },
		{ environment: "preview" },
		{ repository: "other/name" },
	])
		expect(await host.discover({ ...target, ...other }, signal)).toEqual([]);
	expect(resolve).not.toHaveBeenCalled();
	const messages: string[] = [];
	const answers = ["token", "allow"];
	await withProviderHost(
		host,
		async (_, params) => {
			messages.push(JSON.stringify(params));
			return { action: "accept", content: { choice: answers.shift() ?? "" } };
		},
		undefined,
		async () => {
			const access = await selectProviders(process.cwd(), target);
			expect(access).toHaveProperty("credentials");
			expect(messages.join(" ")).not.toContain("test-only-token");
			expect(messages[1]).toContain("prj_relay");
		},
	);
	expect(resolve).toHaveBeenCalledTimes(2);
});
it("refuses a replacement account between inspection and binding", async () => {
	const item = offer();
	item.probe = vi
		.fn()
		.mockResolvedValueOnce(identity)
		.mockResolvedValueOnce({ ...identity, account: "replacement" });
	expect(await scenario([item], ["git", "allow"])).toMatchObject({
		code: "HOBO_PROVIDER_TARGET_MISMATCH",
	});
	expect(item.bind).not.toHaveBeenCalled();
});
it("does not reuse approval outside the active call", async () => {
	const access = await scenario([offer()], ["git", "allow"]);
	expect("recheck" in access && (await access.recheck?.())).toBe(false);
});
