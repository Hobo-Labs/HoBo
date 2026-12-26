import { expect, it, vi } from "vitest";
import { recoverRelaySettings } from "../src/owner-relay-settings.js";
import { ownerApp as app } from "./fixtures/owner-app.js";
import { relaySettings } from "./fixtures/owner-relay-settings.js";

const origin = "https://relay.example.test";
const settings = relaySettings(origin);
const approval = { action: "accept", content: { save: true } };
function fixture() {
	const entries = new Map(Object.entries({ ...app, ...settings }));
	const request = vi.fn<import("../src/mcp-store-choice.js").ClientRequest>(
		async () => ({ action: "cancel" }),
	);
	const deposit = vi.fn(async (values: ReadonlyMap<string, string>) => {
		for (const [key, value] of values) entries.set(key, value);
	});
	const store = { read: async (key: string) => entries.get(key), deposit };
	const run = (id = 10) =>
		recoverRelaySettings(
			store,
			request,
			new AbortController().signal,
			origin,
			id,
		);
	return { entries, request, deposit, run, store };
}
it("reopens a complete verified account without prompting or writing", async () => {
	const { request, deposit, run } = fixture();
	await run();
	expect(request).not.toHaveBeenCalled();
	expect(deposit).not.toHaveBeenCalled();
});
it("recovers only missing inputs and derives account and origin without exposing secrets", async () => {
	const { entries, request, deposit, run } = fixture();
	for (const name of [
		"HOBO_CI_PUBLIC_URL",
		"HOBO_CI_BOOTSTRAP_ACCOUNT_ID",
		"HOBO_CI_CONFIG_JSON",
	])
		entries.delete(name);
	request.mockResolvedValueOnce({
		action: "accept",
		content: { HOBO_CI_CONFIG_JSON: settings.HOBO_CI_CONFIG_JSON },
	});
	request.mockResolvedValueOnce(approval);
	await run();
	expect(request).toHaveBeenCalledTimes(2);
	expect(JSON.stringify(request.mock.calls)).not.toContain(
		settings.HOBO_CI_ACCOUNT_TOKEN,
	);
	expect([...(deposit.mock.calls[0]?.[0].keys() ?? [])].sort()).toEqual([
		"HOBO_CI_BOOTSTRAP_ACCOUNT_ID",
		"HOBO_CI_CONFIG_JSON",
		"HOBO_CI_PUBLIC_URL",
	]);
});
it("lets the owner correct a mistyped token before a single deposit", async () => {
	const { entries, request, deposit, run } = fixture();
	entries.delete("HOBO_CI_ACCOUNT_TOKEN");
	for (const token of ["x".repeat(40), settings.HOBO_CI_ACCOUNT_TOKEN])
		request.mockResolvedValueOnce({
			action: "accept",
			content: { HOBO_CI_ACCOUNT_TOKEN: token },
		});
	request.mockResolvedValueOnce(approval);
	await run();
	expect(request).toHaveBeenCalledTimes(3);
	expect(deposit).toHaveBeenCalledOnce();
});
it("refuses mismatched installation, saved origin or stale readback", async () => {
	const { entries, request, deposit, run } = fixture();
	await expect(run(11)).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(request).toHaveBeenCalledOnce();
	expect(request.mock.calls[0]?.[1].message).toContain("installation 11");
	request.mockClear();
	entries.set("HOBO_CI_PUBLIC_URL", "https://other.example.test");
	await expect(run()).rejects.toThrow();
	expect(deposit).not.toHaveBeenCalled();
	entries.delete("HOBO_CI_PUBLIC_URL");
	request.mockResolvedValueOnce(approval);
	deposit.mockResolvedValueOnce(undefined);
	await expect(run()).rejects.toThrow();
	expect(request).toHaveBeenCalledTimes(2);
});

it("retains the privately entered token while correcting an invalid policy", async () => {
	const { entries, request, deposit, run } = fixture();
	entries.delete("HOBO_CI_ACCOUNT_TOKEN");
	entries.delete("HOBO_CI_CONTROL_TOKENS_JSON");
	for (const content of [
		{ HOBO_CI_CONTROL_TOKENS_JSON: "{}" },
		{ HOBO_CI_ACCOUNT_TOKEN: settings.HOBO_CI_ACCOUNT_TOKEN },
		{ edit: "HOBO_CI_CONTROL_TOKENS_JSON" },
		{ HOBO_CI_CONTROL_TOKENS_JSON: settings.HOBO_CI_CONTROL_TOKENS_JSON },
	]) {
		request.mockResolvedValueOnce({ action: "accept", content });
	}
	request.mockResolvedValueOnce(approval);
	await run();
	expect(request).toHaveBeenCalledTimes(5);
	expect(deposit).toHaveBeenCalledOnce();
	expect(JSON.stringify(request.mock.calls)).not.toContain(
		settings.HOBO_CI_ACCOUNT_TOKEN,
	);
});
it("never persists derived settings when the owner declines", async () => {
	const { entries, deposit, run } = fixture();
	entries.delete("HOBO_CI_BOOTSTRAP_ACCOUNT_ID");
	await expect(run()).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(deposit).not.toHaveBeenCalled();
});

it("reconciles an interrupted write and keeps the remaining values for retry", async () => {
	const { entries, request, deposit, run } = fixture();
	entries.delete("HOBO_CI_PUBLIC_URL");
	entries.delete("HOBO_CI_BOOTSTRAP_ACCOUNT_ID");
	request.mockResolvedValueOnce(approval).mockResolvedValueOnce(approval);
	deposit.mockImplementationOnce(async () => {
		entries.set("HOBO_CI_PUBLIC_URL", origin);
		throw Error("response lost");
	});
	await run();
	expect(deposit).toHaveBeenCalledTimes(2);
	expect(request.mock.calls[1]?.[1].message).not.toContain("Production origin");
	expect(entries.get("HOBO_CI_BOOTSTRAP_ACCOUNT_ID")).toBe("hobo-labs");
});
it("rechecks an unavailable readback without replaying an approved relay write", async () => {
	const { store, entries, request, deposit, run } = fixture();
	entries.delete("HOBO_CI_PUBLIC_URL");
	request
		.mockResolvedValueOnce(approval)
		.mockResolvedValueOnce({ action: "accept", content: {} });
	const read = store.read;
	deposit.mockImplementationOnce(async () => {
		entries.set("HOBO_CI_PUBLIC_URL", origin);
		store.read = async () => {
			store.read = read;
			throw new Error("temporary");
		};
	});
	await run();
	expect(deposit).toHaveBeenCalledOnce();
	expect(request.mock.calls[1]?.[1].recovery).toMatchObject({
		submit: "Retry read",
	});
});

it("rechecks a corrected saved policy without losing private inputs or replaying credentials", async () => {
	const { entries, request, deposit, run } = fixture();
	entries.delete("HOBO_CI_CONFIG_JSON");
	entries.set("HOBO_CI_CONTROL_TOKENS_JSON", "{}");
	request
		.mockResolvedValueOnce({
			action: "accept",
			content: { HOBO_CI_CONFIG_JSON: settings.HOBO_CI_CONFIG_JSON },
		})
		.mockImplementationOnce(async () => {
			entries.set(
				"HOBO_CI_CONTROL_TOKENS_JSON",
				settings.HOBO_CI_CONTROL_TOKENS_JSON,
			);
			return { action: "accept", content: {} };
		})
		.mockResolvedValueOnce(approval);
	await run();
	expect(request).toHaveBeenCalledTimes(3);
	expect(request.mock.calls[1]?.[1].recovery).toMatchObject({
		submit: "Recheck access",
	});
	expect(JSON.stringify(request.mock.calls)).not.toContain(
		settings.HOBO_CI_ACCOUNT_TOKEN,
	);
	expect(JSON.stringify(request.mock.calls)).not.toContain(
		settings.HOBO_CI_CONFIG_JSON,
	);
	expect(deposit).toHaveBeenCalledOnce();
	expect(deposit.mock.calls[0]?.[0]).toEqual(
		new Map([["HOBO_CI_CONFIG_JSON", settings.HOBO_CI_CONFIG_JSON]]),
	);
});

it("does not accept a different GitHub App during account repair", async () => {
	const { entries, request, deposit, run } = fixture();
	entries.set("HOBO_CI_ACCOUNT_TOKEN", "x".repeat(40));
	request.mockImplementationOnce(async () => {
		entries.set("HOBO_CI_ACCOUNT_TOKEN", settings.HOBO_CI_ACCOUNT_TOKEN);
		entries.set("HOBO_CI_GITHUB_APP_ID", "9876543");
		return { action: "accept", content: {} };
	});
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_PREFLIGHT_FAILED",
	});
	expect(request).toHaveBeenCalledOnce();
	expect(deposit).not.toHaveBeenCalled();
});

it("does not reuse a token removed during a policy recheck", async () => {
	const { entries, request, deposit, run } = fixture();
	entries.set("HOBO_CI_CONTROL_TOKENS_JSON", "{}");
	request.mockImplementationOnce(async () => {
		entries.delete("HOBO_CI_ACCOUNT_TOKEN");
		entries.set(
			"HOBO_CI_CONTROL_TOKENS_JSON",
			settings.HOBO_CI_CONTROL_TOKENS_JSON,
		);
		return { action: "accept", content: {} };
	});
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_PREFLIGHT_FAILED",
	});
	expect(request).toHaveBeenCalledOnce();
	expect(deposit).not.toHaveBeenCalled();
});

it("retries an unavailable store read and verifies the corrected token without a write", async () => {
	const { entries, request, deposit, store, run } = fixture();
	entries.set("HOBO_CI_ACCOUNT_TOKEN", "x".repeat(40));
	const read = store.read;
	request
		.mockImplementationOnce(async () => {
			entries.set("HOBO_CI_ACCOUNT_TOKEN", settings.HOBO_CI_ACCOUNT_TOKEN);
			store.read = async () => {
				store.read = read;
				throw new Error("temporary");
			};
			return { action: "accept", content: {} };
		})
		.mockResolvedValueOnce({ action: "accept", content: {} });
	await run();
	expect(request.mock.calls[1]?.[1].recovery).toMatchObject({
		submit: "Retry read",
	});
	expect(request).toHaveBeenCalledTimes(2);
	expect(deposit).not.toHaveBeenCalled();
});
