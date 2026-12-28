import { createTrustedVault } from "@hobo-labs/core";
import { expect, it, vi } from "vitest";
import { takeOwnerBitwardenKey } from "../src/owner-bitwarden-bootstrap.js";

const key = () => ({
	bw_client_id: "user.00000000-0000-0000-0000-000000000000",
	bw_client_secret: "p".repeat(26),
});
const choice = { HOBO_SECRET_STORE: "bitwarden", BWS_SERVER: "eu" };
it("consumes one matching pair only after explicit cloud consent and rechecks the active selection", async () => {
	const input = key();
	const grant = takeOwnerBitwardenKey(input);
	expect(input).toEqual({});
	const vault = createTrustedVault();
	const consent = vi.fn(async () => ({
		action: "accept",
		content: { useKey: true },
	}));
	const current = vi.fn();
	try {
		for (const invalid of [
			{ ...choice, HOBO_SECRET_STORE: "other" },
			{ ...choice, BWS_SERVER: "other" },
			{ ...choice, BITWARDEN_SERVER_URL: "https://self.example.test" },
		])
			await expect(
				grant.connect(invalid, consent, vault, current),
			).rejects.toThrow();
		expect(consent).not.toHaveBeenCalled();
		await expect(
			grant.connect(
				choice,
				async () => ({ action: "decline" }),
				vault,
				current,
			),
		).rejects.toThrow();
		expect(vault.names()).toHaveLength(0);
		current.mockClear();
		await grant.connect(choice, consent, vault, current);
		expect(current).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(consent.mock.calls)).toContain("bitwarden.eu");
		expect(JSON.stringify(consent.mock.calls)).not.toContain(
			key().bw_client_secret,
		);
		expect(vault.has("BW_CLIENTSECRET")).toBe(true);
		expect(vault.has("BW_CLIENTID")).toBe(true);
		await expect(
			grant.connect(choice, consent, vault, current),
		).rejects.toThrow();
		expect(consent).toHaveBeenCalledTimes(1);
	} finally {
		vault.clear();
		grant.clear();
	}
});
it("clears conflicting sign-in names without joining different sources", () => {
	const env = { ...key(), BW_CLIENTID: key().bw_client_id };
	expect(() => takeOwnerBitwardenKey(env)).toThrow();
	expect(env).toEqual({});
});

it("uses a private cloud review once without sending either field to the phone", async () => {
	const account = takeOwnerBitwardenKey(key());
	const vault = createTrustedVault();
	const request = vi.fn(async () => ({
		action: "accept",
		content: { rememberBitwarden: true, BWS_SERVER: "eu" },
	}));
	try {
		const review = await account.review(
			request,
			new AbortController().signal,
			true,
		);
		expect(request).toHaveBeenCalledTimes(1);
		const rendered = JSON.stringify(request.mock.calls);
		expect(rendered).toContain("BWS_SERVER");
		expect(rendered).toContain("rememberBitwarden");
		expect(rendered).not.toContain("BITWARDEN_SERVER_URL");
		expect(rendered).not.toContain(key().bw_client_id);
		expect(rendered).not.toContain(key().bw_client_secret);
		expect(review.settings).toEqual({ BWS_SERVER: "eu" });
		const current = vi.fn();
		review.seed(choice, vault, current);
		expect(current).toHaveBeenCalled();
		expect(vault.has("BW_CLIENTSECRET")).toBe(true);
		expect(() => review.seed(choice, vault, current)).toThrow();
		expect(request).toHaveBeenCalledTimes(1);
	} finally {
		vault.clear();
		account.clear();
	}
});

it.each([
	{ ...choice, BWS_SERVER: "us" },
	{ ...choice, BITWARDEN_SERVER_URL: "https://self.example.test" },
	{ ...choice, HOBO_SECRET_STORE: "other" },
])("refuses a change to a reviewed destination", async (actual) => {
	const account = takeOwnerBitwardenKey(key());
	const vault = createTrustedVault();
	try {
		const review = await account.review(
			async () => ({
				action: "accept",
				content: { useKey: true, BWS_SERVER: "eu" },
			}),
			new AbortController().signal,
			false,
		);
		expect(() => review.seed(actual, vault, vi.fn())).toThrow();
		expect(vault.names()).toEqual([]);
	} finally {
		vault.clear();
		account.clear();
	}
});

it("groups only missing credentials into the same private reader review", async () => {
	const { reviewNewReader } = await import(
		"../src/owner-bitwarden-bootstrap.js"
	);
	const pair = key();
	const vault = createTrustedVault();
	const request = vi.fn(async () => ({
		action: "accept",
		content: {
			BWS_SERVER: "eu",
			rememberBitwarden: true,
			clientId: pair.bw_client_id,
			clientSecret: pair.bw_client_secret,
		},
	}));
	const approval = await reviewNewReader(request, new AbortController().signal);
	try {
		expect(request).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(request.mock.calls)).toContain("clientSecret");
		expect(JSON.stringify(approval)).not.toContain(pair.bw_client_secret);
		expect(approval.settings).toEqual({ BWS_SERVER: "eu" });
		approval.seed(choice, vault, vi.fn());
		expect(vault.has("BW_CLIENTSECRET")).toBe(true);
	} finally {
		approval.clear();
		vault.clear();
	}
});

it("rejects a second review and clears the approved key on cancellation", async () => {
	const account = takeOwnerBitwardenKey(key());
	const vault = createTrustedVault();
	const request = vi.fn(async () => ({
		action: "accept",
		content: { useKey: true, BWS_SERVER: "us" },
	}));
	const controller = new AbortController();
	const pending = account.review(request, controller.signal, false);
	await expect(
		account.review(request, controller.signal, false),
	).rejects.toThrow();
	const review = await pending;
	controller.abort();
	expect(() =>
		review.seed({ ...choice, BWS_SERVER: "us" }, vault, vi.fn()),
	).toThrow();
	expect(request).toHaveBeenCalledTimes(1);
	expect(vault.names()).toEqual([]);
	account.clear();
});
