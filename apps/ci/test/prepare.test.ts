import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";
import { expect, it, vi } from "vitest";
import { OwnerSelectionChangedError, prepareCi } from "../src/index.js";

function fixture() {
	return {
		vault: createTrustedVault(),
		ownerVault: createTrustedVault(),
		retainedSignIns: ["session"],
		assertCurrent: vi.fn(),
		hydrate: vi.fn(),
		persist: vi.fn(),
	};
}

it("passes only deployment credentials to convergence and retains selected sign-ins", async () => {
	const bindings = fixture();
	const credentials = await prepareCi({
		...bindings,
		async connect(vault, handoff) {
			vault.put("session", "fixture");
			vault.put("temporary", "discard");
			handoff.put("deploy", "fixture");
			return handoff;
		},
	});
	expect(credentials.names()).toEqual(["deploy"]);
	expect(bindings.ownerVault.names()).toEqual(["session"]);
	expect(bindings.vault.names()).toEqual([]);
	expect(bindings.persist).toHaveBeenCalledOnce();
});

it("clears both vaults and skips persistence after a change of owner", async () => {
	const bindings = fixture();
	let credentials: TrustedVault | undefined;
	bindings.assertCurrent.mockImplementation(() => {
		throw new Error("stale");
	});
	await expect(
		prepareCi({
			...bindings,
			async connect(vault, handoff) {
				credentials = handoff;
				handoff.put("deploy", "fixture");
				vault.put("session", "fixture");
			},
		}),
	).rejects.toThrow(OwnerSelectionChangedError);
	expect(credentials?.names()).toEqual([]);
	expect(bindings.vault.names()).toEqual([]);
	expect(bindings.ownerVault.names()).toEqual([]);
	expect(bindings.persist).not.toHaveBeenCalled();
});
