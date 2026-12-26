import {
	existsSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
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
