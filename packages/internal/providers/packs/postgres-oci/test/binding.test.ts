import assert from "node:assert/strict";
import type { JsonValue } from "@hobo/core/json";
import { PackError } from "@hobo/packs-framework";
import { redactSecretRef } from "@hobo/secrets-locators";
import { describe, it } from "vitest";
import { buildPostgresBinding } from "../src/index.js";
import {
	CERTIFICATE_REF,
	SUPERUSER_REF,
	verifiedPostgresPack,
} from "./harness.js";

const manifest = verifiedPostgresPack();

const INPUT = {
	bindingId: "binding-pg-main",
	resourceRef: "camp-demo/pg-main",
	host: "pg-main.camp-demo.hobo.localhost",
	database: "app",
	role: "app_owner",
	credentialRef: SUPERUSER_REF,
	tls: false,
	producerEvidenceRef: "hobo.evidence/pack.postgres.oci@2026-08-08",
};

describe("buildPostgresBinding", () => {
	it("refuses a host that carries embedded credentials", () => {
		assert.throws(() =>
			buildPostgresBinding(manifest, {
				...INPUT,
				host: "app:hunter2@pg-main.internal",
			}),
		);
	});

	it("refuses to claim TLS without naming the certificate to verify against", () => {
		assert.throws(
			() => buildPostgresBinding(manifest, { ...INPUT, tls: true }),
			(error: JsonValue) => {
				assert.ok(error instanceof PackError);
				assert.equal(error.code, "PACK_CONFIGURATION_INVALID");
				return true;
			},
		);
	});

	it("accepts a TLS binding that references its certificate", () => {
		const binding = buildPostgresBinding(manifest, {
			...INPUT,
			tls: true,
			certificateRef: CERTIFICATE_REF,
		});
		assert.equal(binding.endpoints[0]?.addressRef.tls, true);
		assert.equal(binding.certificateRef, CERTIFICATE_REF);
	});

	it("redacts to something safe to log", () => {
		const binding = buildPostgresBinding(manifest, INPUT);
		const redacted = redactSecretRef(binding.credentialRef ?? "");
		assert.ok(!redacted.includes("superuser"));
	});
});
