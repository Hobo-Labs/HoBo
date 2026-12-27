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
