import { BitwardenError } from "@hobo/secrets-bitwarden";
import { expect, it, vi } from "vitest";
import { recoverOwnerApp } from "../src/owner-app-recovery.js";
import type { RelaySetupStore } from "../src/owner-store-session.js";
import { ownerApp, ownerChecks, ownerTarget } from "./fixtures/owner-app.js";

const signal = new AbortController().signal;
const key = "HOBO_CI_GITHUB_APP_PRIVATE_KEY";
const secret = "HOBO_CI_GITHUB_APP_CLIENT_SECRET";
function fixture() {
	const entries = new Map(Object.entries(ownerApp));
	const store: RelaySetupStore = {
		read: async (name) => entries.get(name),
		deposit: async (values) => {
			for (const [name, value] of values) entries.set(name, value);
		},
	};
	const deposit = vi.spyOn(store, "deposit");
	return { store, entries, deposit };
}
it("verifies all saved entries without collecting or writing again", async () => {
	const { store, deposit } = fixture();
	const request = vi.fn();
	const verify = vi.fn(ownerChecks.verify);
	expect(
		await recoverOwnerApp(store, request, signal, ownerTarget, {
			...ownerChecks,
			verify,
		}),
	).toMatchObject({ installationId: 10 });
	expect(verify).toHaveBeenCalledOnce();
	expect(request).not.toHaveBeenCalled();
	expect(deposit).not.toHaveBeenCalled();
});
it("retains valid input, retries only the invalid entry and restores a flattened PEM", async () => {
	const { store, entries, deposit } = fixture();
	entries.delete(secret);
	entries.delete(key);
	entries.delete("HOBO_CI_GITHUB_APP_CLIENT_ID");
	const request = vi
		.fn()
		.mockResolvedValueOnce({
			action: "accept",
			content: { [key]: ownerApp[key].replaceAll("\n", ""), [secret]: "short" },
		})
		.mockResolvedValueOnce({
			action: "accept",
			content: { [secret]: ownerApp[secret] },
		})
		.mockResolvedValueOnce({ action: "accept", content: { save: true } });
	expect(
		await recoverOwnerApp(store, request, signal, ownerTarget, ownerChecks),
	).toMatchObject({ installationId: 10 });
	expect(deposit).toHaveBeenCalledOnce();
	expect(entries).toEqual(new Map(Object.entries(ownerApp)));
	expect(
		Object.keys(request.mock.calls[1]?.[1].requestedSchema.properties),
	).toEqual([secret]);
	const rendered = JSON.stringify(request.mock.calls);
	for (const value of [
		ownerApp[secret],
		ownerApp[key],
		ownerApp.HOBO_CI_WEBHOOK_SECRET,
		"short",
	])
		expect(rendered).not.toContain(value);
});
it("never writes after failed verification or denied approval", async () => {
	const { store, entries, deposit } = fixture();
	entries.delete("HOBO_CI_GITHUB_APP_CLIENT_ID");
	const request = vi.fn().mockResolvedValue({ action: "cancel", content: {} });
	for (const verify of [
		async () => undefined,
		ownerChecks.verify,
		async () => ({ organizationRunnersRequired: true }) as const,
	]) {
		await expect(
			recoverOwnerApp(store, request, signal, ownerTarget, {
				...ownerChecks,
				verify,
			}),
		).rejects.toThrow();
	}
	expect(deposit).not.toHaveBeenCalled();
});
it("does not treat a denied read as missing or expose a provider error", async () => {
	const { store, deposit } = fixture();
	vi.spyOn(store, "read").mockRejectedValueOnce(
		Error("private provider output"),
	);
	const request = vi.fn().mockResolvedValue({ action: "cancel", content: {} });
	await expect(
		recoverOwnerApp(store, request, signal, ownerTarget, ownerChecks),
	).rejects.toThrow();
	expect(JSON.stringify(request.mock.calls)).not.toContain(
		"private provider output",
	);
	expect(request.mock.calls[0]?.[1].requestedSchema.properties).toEqual({});
	expect(deposit).not.toHaveBeenCalled();
});

it("checks the Yard hint with the App key and reopens after a partial write", async () => {
	const { store, entries, deposit } = fixture();
	entries.delete("HOBO_CI_GITHUB_APP_ID");
	entries.delete("HOBO_CI_GITHUB_APP_CLIENT_ID");
	const lookup = vi.fn(ownerChecks.lookup);
	const verify = vi.fn(ownerChecks.verify);
	const approve = { action: "accept", content: { save: true } };
	const request = vi
		.fn()
		.mockResolvedValueOnce(approve)
		.mockResolvedValueOnce({ action: "accept", content: {} })
		.mockResolvedValueOnce(approve);
	deposit.mockImplementationOnce(async () => {
		entries.set(
			"HOBO_CI_GITHUB_APP_CLIENT_ID",
			ownerApp.HOBO_CI_GITHUB_APP_CLIENT_ID,
		);
		throw Error("provider reply lost");
	});
	await recoverOwnerApp(store, request, signal, ownerTarget, {
		lookup,
		verify,
	});
	expect(lookup).toHaveBeenCalledOnce();
	expect(verify).toHaveBeenCalledTimes(2);
	expect(deposit).toHaveBeenCalledTimes(2);
	expect(entries).toEqual(new Map(Object.entries(ownerApp)));
	expect(JSON.stringify(request.mock.calls)).not.toContain(
		"provider reply lost",
	);
});
it("refuses unsolicited private fields before dispatch", async () => {
	const { store, entries, deposit } = fixture();
	entries.delete(secret);
	const request = vi.fn().mockResolvedValueOnce({
		action: "accept",
		content: { [secret]: ownerApp[secret], extra: "unexpected" },
	});
	await expect(
		recoverOwnerApp(store, request, signal, ownerTarget, ownerChecks),
	).rejects.toThrow();
	expect(deposit).not.toHaveBeenCalled();
});
it("tells the owner which entry is not HoBo's when the store refuses the deposit", async () => {
	const { store, entries, deposit } = fixture();
	entries.delete("HOBO_CI_GITHUB_APP_CLIENT_ID");
	deposit.mockRejectedValueOnce(
		new BitwardenError(
			"update secret",
			"ownership-unproven",
			`"${key}" lacks HoBo's mark`,
		),
	);
	const request = vi
		.fn()
		.mockResolvedValueOnce({ action: "accept", content: { save: true } })
		.mockResolvedValue({ action: "cancel", content: {} });
	await expect(
		recoverOwnerApp(store, request, signal, ownerTarget, ownerChecks),
	).rejects.toThrow();
	expect(request.mock.calls[1]?.[1].message).toContain(
		`"${key}" lacks HoBo's mark`,
	);
});
