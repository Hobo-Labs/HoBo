import fs, {
	existsSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withComponentClaim } from "../src/component-claim.js";

const roots: string[] = [];
function claim() {
	const root = mkdtempSync(join(tmpdir(), "wasm-claim-"));
	roots.push(root);
	return join(root, "claim");
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

it("shares a cold result between independent claimants and checks the cache again", async () => {
	const path = claim();
	let runs = 0;
	let value: string | undefined;
	const run = () =>
		withComponentClaim(
			path,
			() => value,
			async () => {
				runs++;
				await Promise.resolve();
				value = "ready";
				return value;
			},
		);
	expect(await Promise.all([run(), run(), run()])).toEqual([
		"ready",
		"ready",
		"ready",
	]);
	expect(runs).toBe(1);
	expect(existsSync(path)).toBe(false);
});

it("releases a failed claim so a waiting builder can retry", async () => {
	const path = claim();
	const failed = withComponentClaim(
		path,
		() => undefined,
		async () => {
			throw new Error("compile failed");
		},
	);
	const next = withComponentClaim(
		path,
		() => undefined,
		async () => "retried",
	);
	await expect(failed).rejects.toThrow("compile failed");
	expect(await next).toBe("retried");
	expect(existsSync(path)).toBe(false);
});

it("claims a retry when the previous owner leaves before inspection", async () => {
	const path = claim();
	writeFileSync(path, String(process.pid));
	const probe = vi.spyOn(fs, "statSync").mockImplementationOnce(() => {
		rmSync(path);
		throw Object.assign(new Error("released"), { code: "ENOENT" });
	});
	syncBuiltinESMExports();
	try {
		const owned = await withComponentClaim(
			path,
			() => undefined,
			async () => existsSync(path),
		);
		expect(owned).toBe(true);
		expect(existsSync(path)).toBe(false);
	} finally {
		probe.mockRestore();
		syncBuiltinESMExports();
	}
});

it("ignores an expired claim without removing another writer's file", async () => {
	const path = claim();
	writeFileSync(path, String(process.pid));
	utimesSync(path, 0, 0);
	expect(
		await withComponentClaim(
			path,
			() => undefined,
			async () => "compiled",
		),
	).toBe("compiled");
	expect(existsSync(path)).toBe(true);
});
