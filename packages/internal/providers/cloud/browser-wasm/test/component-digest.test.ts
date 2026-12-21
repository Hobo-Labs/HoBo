import { expect, it } from "vitest";
import { createWebCryptoDigest } from "../src/manifest.js";

it("snapshots just the requested component view on fixed, shared and resizable storage", async () => {
	const digest = createWebCryptoDigest();
	for (const backing of [
		new ArrayBuffer(5),
		new SharedArrayBuffer(5),
		new ArrayBuffer(5, { maxByteLength: 10 }),
	]) {
		const bytes = new Uint8Array(backing);
		bytes.set([0, 97, 98, 99, 0]);
		const pending = digest(bytes.subarray(1, 4));
		bytes.fill(0);
		await expect(pending).resolves.toBe(
			"sha256-ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	}
});
