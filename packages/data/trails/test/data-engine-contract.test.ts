import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "vitest";
import { defineTrail } from "../src/definition.js";

function dataTrail(pattern?: "snapshot-and-tail") {
	return defineTrail({
		id: "app.orders.move",
		version: "2026.11.10.1",
		targets: ["silo-b"],
		steps: [
			{
				id: "data-dual",
				kind: "continuous-dual-data",
				data: {
					mode: "cdc-dual",
					transformId: "orders.replicate",
					checksum: `sha256:${"c".repeat(64)}`,
					...(pattern === undefined ? undefined : { pattern }),
				},
			},
		],
	});
}

describe("Trails stays engine-neutral", () => {
	test("no source file in this package imports an engine or node:sqlite", () => {
		const src = path.join(
			path.dirname(fileURLToPath(import.meta.url)),
			"..",
			"src",
		);
		const offenders = readdirSync(src)
			.filter((name) => name.endsWith(".ts"))
			.filter((name) =>
				/from\s+["'](node:sqlite|@hobo\/data-(?!core["'])[a-z-]+)["']/u.test(
					readFileSync(path.join(src, name), "utf8"),
				),
			);
		assert.deepEqual(offenders, []);
	});
});

describe("a data step may name its migration pattern", () => {
	test("the pattern is optional, validated, and part of the content hash only when present", () => {
		const without = dataTrail();
		const withPattern = dataTrail("snapshot-and-tail");
		assert.equal(withPattern.steps[0]?.data?.pattern, "snapshot-and-tail");
		assert.notEqual(without.contentHash, withPattern.contentHash);
		assert.equal(without.contentHash, dataTrail().contentHash);
		assert.throws(
			() =>
				defineTrail({
					id: "bad",
					version: "1",
					steps: [
						{
							id: "s",
							kind: "data-transform",
							data: {
								mode: "bulk",
								transformId: "t",
								checksum: `sha256:${"a".repeat(64)}`,
								pattern: "copy-and-hope" as "offline-copy",
							},
						},
					],
				}),
			/unknown migration pattern/u,
		);
	});
});
