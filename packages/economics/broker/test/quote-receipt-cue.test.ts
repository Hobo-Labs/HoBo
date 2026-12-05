import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { JsonObject } from "../src/json.js";

it("requires a complete independent quote for unknown catalog prices", () => {
	const root = fileURLToPath(new URL("../../../../", import.meta.url));
	const schema = fileURLToPath(
		new URL("../data-models/broker.cue", import.meta.url),
	);
	const cue =
		process.env.HOBO_CUE_BIN ||
		join(
			root,
			".tools/cue/v0.14.0",
			process.platform === "win32" ? "cue.exe" : "cue",
		);
	const directory = mkdtempSync(join(tmpdir(), "hobo-quote-receipt-cue-"));
	const receipt = {
		schema_version: "hobo.broker/v1",
		request_id: "r",
		broker_id: "b",
		catalog_hash: "sha256:c",
		policy_hash: "sha256:p",
		placement_policy_id: "policy",
		placements: [
			{
				resource_id: "r",
				provider_id: "p",
				definition_id: "d",
				region: "us",
				sku: "",
				unit: "unknown",
				marginal_price: "",
				pricing_status: "unknown",
			},
		],
		quote_hash: "sha256:q",
		pricing_binding_digest: "sha256:b",
		authorized_usd: 2,
	};
	const vet = (value: JsonObject) => {
		const file = join(directory, "receipt.json");
		writeFileSync(file, JSON.stringify(value));
		return spawnSync(
			cue,
			["vet", "-c", "-d", "#ResolutionReceipt", schema, file],
			{ encoding: "utf8", timeout: 15000 },
		);
	};
	try {
		const valid = vet(receipt);
		expect(valid.status, valid.stderr || valid.error?.message).toBe(0);
		for (const field of [
			"quote_hash",
			"pricing_binding_digest",
			"authorized_usd",
		] as const) {
			const missing = Object.fromEntries(
				Object.entries(receipt).filter(([key]) => key !== field),
			);
			expect(vet(missing).status, field).not.toBe(0);
		}
		const fabricated = {
			...receipt,
			placements: [{ ...receipt.placements[0], marginal_price: "0" }],
		};
		expect(vet(fabricated).status).not.toBe(0);
		const falseZero = {
			...receipt,
			placements: [
				{
					...receipt.placements[0],
					sku: "s",
					unit: "hour",
					marginal_price: "1",
					pricing_status: "verified-zero",
				},
			],
		};
		expect(vet(falseZero).status).not.toBe(0);
		const paddedUnknown = {
			...receipt,
			placements: [
				{
					...receipt.placements[0],
					sku: "s",
					unit: " UNKNOWN ",
					marginal_price: "1",
					pricing_status: "estimate",
				},
			],
		};
		expect(vet(paddedUnknown).status).not.toBe(0);
		const oversizedUnit = {
			...receipt,
			placements: [{ ...receipt.placements[0], unit: "x".repeat(129) }],
		};
		expect(vet(oversizedUnit).status).not.toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
