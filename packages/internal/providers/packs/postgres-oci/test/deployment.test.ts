import assert from "node:assert/strict";
import { PackError, parsePackConfiguration } from "@hobo/packs-framework";
import { describe, it } from "vitest";

import { buildPostgresContainerSpec } from "../src/index.js";
import { SUPERUSER_REF, verifiedPostgresPack } from "./harness.js";

const manifest = verifiedPostgresPack();

const VOLUME_BINDING = {
	volumeName: "pgdata",
	storage: { kind: "local-volume", volumeId: "vol-pg-0001" },
} as const;

type PostgresConfigValues = {
	dataVolume: string;
	superuserPasswordRef: string;
	databaseName?: string;
	ownerRole?: string;
	hostAuthMethod?: string;
	maxConnections?: number;
};

function configWith(
	values: PostgresConfigValues,
	bindings: readonly (typeof VOLUME_BINDING)[] = [VOLUME_BINDING],
) {
	return parsePackConfiguration(manifest, { values, volumeBindings: bindings });
}

function expectPackError(fn: () => void, code: string): void {
	try {
		fn();
	} catch (error) {
		assert.ok(
			error instanceof PackError,
			`expected PackError, got ${String(error)}`,
		);
		assert.equal(error.code, code);
		return;
	}
	throw new Error(`expected ${code} but nothing was thrown`);
}

describe("buildPostgresContainerSpec", () => {
	it("applies the declared defaults for the optional keys", () => {
		const spec = buildPostgresContainerSpec(
			manifest,
			configWith({ dataVolume: "pgdata", superuserPasswordRef: SUPERUSER_REF }),
		);
		assert.equal(spec.env.POSTGRES_DB, "app");
		assert.equal(spec.env.POSTGRES_USER, "postgres");
		assert.equal(spec.env.POSTGRES_HOST_AUTH_METHOD, "scram-sha-256");
		assert.equal(
			spec.env.POSTGRES_INITDB_ARGS,
			"--auth-host=scram-sha-256 --set=password_encryption=scram-sha-256",
		);
		assert.deepEqual(spec.command, ["postgres", "-c", "max_connections=100"]);
	});

	it("applies md5 to loopback connections and still stores SCRAM verifiers", () => {
		const { env } = buildPostgresContainerSpec(
			manifest,
			configWith({
				dataVolume: "pgdata",
				superuserPasswordRef: SUPERUSER_REF,
				hostAuthMethod: "md5",
			}),
		);
		assert.equal(env.POSTGRES_HOST_AUTH_METHOD, "md5");
		assert.equal(
			env.POSTGRES_INITDB_ARGS,
			"--auth-host=md5 --set=password_encryption=scram-sha-256",
		);
	});

	it("refuses external object storage for PGDATA", () => {
		expectPackError(
			() =>
				parsePackConfiguration(manifest, {
					values: { dataVolume: "pgdata", superuserPasswordRef: SUPERUSER_REF },
					volumeBindings: [
						{
							volumeName: "pgdata",
							storage: {
								kind: "external-storage",
								storageRef: "s3://backups/pg",
							},
						},
					],
				}),
			"PACK_PERSISTENCE_REQUIRED",
		);
	});

	it("refuses a plaintext connection string where the credential locator belongs", () => {
		assert.throws(() =>
			configWith({
				dataVolume: "pgdata",
				superuserPasswordRef: "postgresql://postgres:hunter2@pg-main:5432/app",
			}),
		);
	});

	it("rejects a database name that is not a safe identifier", () => {
		expectPackError(
			() =>
				buildPostgresContainerSpec(
					manifest,
					configWith({
						dataVolume: "pgdata",
						superuserPasswordRef: SUPERUSER_REF,
						databaseName: 'app"; DROP DATABASE postgres; --',
					}),
				),
			"PACK_OPERATION_FAILED",
		);
	});

	it("rejects a dataVolume that does not name the declared volume", () => {
		expectPackError(
			() =>
				buildPostgresContainerSpec(
					manifest,
					parsePackConfiguration(manifest, {
						values: {
							dataVolume: "scratch",
							superuserPasswordRef: SUPERUSER_REF,
						},
						volumeBindings: [VOLUME_BINDING],
					}),
				),
			"PACK_PERSISTENCE_REQUIRED",
		);
	});

	it("rejects max_connections outside the declared range", () => {
		expectPackError(
			() =>
				configWith({
					dataVolume: "pgdata",
					superuserPasswordRef: SUPERUSER_REF,
					maxConnections: 1,
				}),
			"PACK_CONFIGURATION_INVALID",
		);
	});
});
