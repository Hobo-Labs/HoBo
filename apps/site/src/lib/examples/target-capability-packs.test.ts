import { describe, expect, it } from "vitest";
import {
	preferDegradesFromNative,
	TARGET_CAPABILITY_PACKS,
} from "./target-capability-packs.js";

describe("Matching-honest target capability packs", () => {
	it("lakebed native ports exclude queue/container fiction", () => {
		const pack = TARGET_CAPABILITY_PACKS.lakebed;
		expect(pack.native).toEqual(
			expect.arrayContaining(["compute", "kv", "objectStore", "database"]),
		);
		expect(pack.native).not.toContain("queue");
		expect(pack.preferDegrades.queue).toBe("memory");
		expect(pack.supportsAnonymousTemporaryDeploy).toBe(true);
		expect(pack.canHostNow).toBe(true);
	});

	it("cloudflare native ports match Workers/KV/R2 only", () => {
		const pack = TARGET_CAPABILITY_PACKS.cloudflare;
		expect(pack.native).toEqual(
			expect.arrayContaining(["compute", "kv", "objectStore"]),
		);
		expect(pack.preferDegrades.queue).toBe("memory");
		expect(pack.preferDegrades.container).toMatch(/not native/);
	});

	it("offers only providers with a working anonymous temporary deploy", () => {
		expect(Object.keys(TARGET_CAPABILITY_PACKS).sort()).toEqual([
			"browser-wasm",
			"cloudflare",
			"lakebed",
			"netlify",
			"webernetes",
		]);
		for (const pack of Object.values(TARGET_CAPABILITY_PACKS)) {
			expect(pack.supportsAnonymousTemporaryDeploy).toBe(true);
			expect(pack.canHostNow).toBe(true);
		}
	});

	it("preferDegradesFromNative mirrors Matching prefer lowers", () => {
		expect(preferDegradesFromNative(["compute", "http"])).toMatchObject({
			kv: "memory",
			queue: "memory",
		});
	});
});
