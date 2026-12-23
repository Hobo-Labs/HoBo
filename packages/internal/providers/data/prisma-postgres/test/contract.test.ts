import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";

import pact from "../contracts/provider-prisma-postgres-create-db.pact.json" with {
	type: "json",
};
import { buildCreateDbArgv, PINNED_CREATE_DB_SPECIFIER } from "../src/cli.js";
import {
	type CreateInput,
	createInMemoryIdempotencyStore,
	createPrismaClient,
} from "../src/client.js";
import { parsePostgresConnectionUri } from "../src/connection-string.js";
import { PRISMA_DOCUMENTED_TTL_HOURS } from "../src/driver.js";
import {
	createStubRunner,
	FIXTURE_NOW_MS,
	fixedClock,
	fixture,
} from "./harness.js";

type Recorded = {
	readonly request: {
		readonly argv: readonly string[];
		readonly environment?: Readonly<Record<string, string>>;
		readonly timeoutMs?: number;
		readonly maxOutputBytes?: number;
	};
	readonly response: {
		readonly status: number;
		readonly body?: string | JsonObject;
		readonly stdoutFixture?: string;
		readonly parsedInto?: JsonObject;
		readonly mapsToHoboCode?: string;
	};
};

const interactions = pact.interactions.map(
	({ description, request, response }): [string, Recorded] => [
		description,
		{ request: request.body, response },
	],
);

type Placement = Omit<CreateInput, "idempotencyKey">;

const placements = new Map<string, Placement>([
	[
		"create in a documented region, as one fused argv element",
		{ region: "eu-central-1" },
	],
	[
		"ask for a shorter lifetime than the 24-hour default",
		{ region: "eu-central-1", ttl: "4h" },
	],
]);

describe("create-db process boundary pact", () => {
	it("pins the version the pact was written against", () => {
		expect(PINNED_CREATE_DB_SPECIFIER).toBe(pact.metadata.boundary.specifier);
	});

	it.each(interactions)("%s", async (description, { request, response }) => {
		const placement = placements.get(description) ?? {};
		const stdout =
			response.stdoutFixture === undefined
				? ""
				: fixture(response.stdoutFixture);
		if (response.stdoutFixture !== undefined && response.body !== undefined)
			expect(JSON.parse(stdout)).toMatchObject(response.body);

		const runner = createStubRunner([
			{ code: response.status, stdout, stderr: "" },
		]);
		const creating = createPrismaClient({
			runner,
			store: createInMemoryIdempotencyStore(),
			clock: fixedClock(FIXTURE_NOW_MS),
		}).create({ idempotencyKey: "hobo-prisma-contract-01", ...placement });
		if (response.mapsToHoboCode === undefined)
			await expect(creating).resolves.toMatchObject({ kind: "created" });
		else
			await expect(creating).rejects.toMatchObject({
				code: response.mapsToHoboCode,
			});

		expect(runner.runs).toHaveLength(1);
		expect(runner.runs[0]?.argv).toEqual(request.argv);
		if (request.environment !== undefined)
			expect(runner.runs[0]?.options.env).toEqual(request.environment);
		if (request.timeoutMs !== undefined)
			expect(runner.runs[0]?.options.timeoutMs).toBe(request.timeoutMs);
		if (request.maxOutputBytes !== undefined)
			expect(buildCreateDbArgv(placement).maxOutputBytes).toBe(
				request.maxOutputBytes,
			);

		if (response.parsedInto === undefined) return;
		const outcome = await creating;
		if (outcome.kind !== "created") throw new Error("nothing was created");
		const { connectionString, claimUrl, expirySource } = outcome.result;
		const { host, port, database, tls } = parsePostgresConnectionUri(
			String(connectionString),
		);
		expect({
			claimHost: new URL(claimUrl).host,
			endpoint: { host, port, databaseName: database, tls },
			expirySource,
			documentedTtlHours: PRISMA_DOCUMENTED_TTL_HOURS,
		}).toEqual(response.parsedInto);
	});
});
