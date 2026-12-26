import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";
import {
	laneResourceName,
	type ManagedPostgres,
	runManagedPostgresLane,
} from "./support/managed-postgres-lane.js";
import {
	cloudSqlPostgres,
	neonPostgres,
	type ProviderDeps,
	prismaPostgres,
} from "./support/managed-postgres-providers.js";
import {
	checkPostgresProfile,
	identifyServer,
} from "./support/postgres-session.js";

const session = await establishLiveOwnerSession();
const receipts = fileURLToPath(
	new URL("../../../.hobo/managed-postgres/", import.meta.url),
);
const sleep = async (ms: number) => {
	await delay(ms);
};
const deps: ProviderDeps = { fetchImpl: globalThis.fetch, sleep };

interface Lane {
	readonly slug: string;
	readonly title: string;
	readonly entry: string;
	readonly scope: string;
	readonly variables: readonly string[];
	readonly connect: (
		token: string,
		read: (variable: string) => string,
	) => ManagedPostgres;
}

const lanes: readonly Lane[] = [
	{
		slug: "neon",
		title: "Neon",
		entry: "NEON_API_KEY",
		scope: "neon://projects",
		variables: ["HOBO_NEON_LIVE_ORG_ID", "HOBO_NEON_LIVE_REGION"],
		connect: (token, read) =>
			neonPostgres(
				{
					organizationId: read("HOBO_NEON_LIVE_ORG_ID"),
					region: read("HOBO_NEON_LIVE_REGION"),
				},
				token,
				deps,
			),
	},
	{
		slug: "prisma",
		title: "Prisma Postgres",
		entry: "PRISMA_SERVICE_TOKEN",
		scope: "prisma://projects",
		variables: ["HOBO_PRISMA_LIVE_REGION"],
		connect: (token, read) =>
			prismaPostgres({ region: read("HOBO_PRISMA_LIVE_REGION") }, token, deps),
	},
	{
		slug: "cloud-sql",
		title: "Cloud SQL for PostgreSQL",
		entry: "GOOGLE_OAUTH_ACCESS_TOKEN",
		scope: "gcp://sqladmin",
		variables: [
			"HOBO_CLOUD_SQL_LIVE_PROJECT_ID",
			"HOBO_CLOUD_SQL_LIVE_REGION",
			"HOBO_CLOUD_SQL_LIVE_TIER",
			"HOBO_CLOUD_SQL_LIVE_CLIENT_CIDR",
		],
		connect: (token, read) =>
			cloudSqlPostgres(
				{
					projectId: read("HOBO_CLOUD_SQL_LIVE_PROJECT_ID"),
					region: read("HOBO_CLOUD_SQL_LIVE_REGION"),
					tier: read("HOBO_CLOUD_SQL_LIVE_TIER"),
					clientCidr: read("HOBO_CLOUD_SQL_LIVE_CLIENT_CIDR"),
				},
				token,
				deps,
			),
	},
];

for (const { slug, title, entry, scope, variables, connect } of lanes) {
	const ready =
		session.established &&
		variables.every((variable) => Boolean(process.env[variable]));
	describe.skipIf(!ready)(
		`${title} live lane (creates and deletes a billable database; needs ${ownerEntry(entry)} in the owner's store session: ${OWNER_SESSION_PRECONDITION}; and ${variables.join(", ")})`,
		() => {
			it("provisions, meets the PostgreSQL profile and is deleted", async () => {
				const token = await session.resolve(ownerEntry(entry), scope);
				expect(token).not.toBe("");
				const run = randomBytes(4).toString("hex");
				process.stderr.write(
					`${title} resource of this run: ${laneResourceName(run)}\n`,
				);
				const receipt = await runManagedPostgresLane(
					run,
					connect(token, (variable) => String(process.env[variable])),
					{
						identify: identifyServer,
						check: checkPostgresProfile,
						sleep,
						now: Date.now,
					},
				);
				const recorded = `${JSON.stringify(receipt, null, "\t")}\n`;
				expect(recorded.includes(token)).toBe(false);
				mkdirSync(receipts, { recursive: true });
				writeFileSync(`${receipts}${slug}.json`, recorded);
				expect(receipt.cleanup).toEqual({ remaining: 0 });
				expect(receipt.failure).toBeUndefined();
				expect(receipt.conformance.length).toBeGreaterThan(0);
				expect(receipt.conformance.filter(({ passed }) => !passed)).toEqual([]);
			}, 14_400_000);
		},
	);
}
