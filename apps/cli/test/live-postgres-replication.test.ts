import { NATIVE_CONFORMANCE_CASE_IDS } from "@hobo/data-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	createHostedDatabase,
	foldPoisonTwice,
	type HostedDatabase,
	hostedServerUrl,
	replicateBetween,
} from "./support/hosted-postgres.js";
import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";

const SOURCE_REF = ownerEntry("POSTGRES_LIVE_SOURCE_PASSWORD");
const TARGET_REF = ownerEntry("POSTGRES_LIVE_TARGET_PASSWORD");
const session = await establishLiveOwnerSession();

const live = {
	source: process.env.HOBO_POSTGRES_LIVE_SOURCE_URL,
	target: process.env.HOBO_POSTGRES_LIVE_TARGET_URL,
};
const ready = session.established && Object.values(live).every(Boolean);
const now = new Date().toISOString();

describe.skipIf(!ready)(
	`hosted PostgreSQL replication and quarantine (needs ${SOURCE_REF} and ${TARGET_REF} in the owner's store session: ${OWNER_SESSION_PRECONDITION}; and HOBO_POSTGRES_LIVE_SOURCE_URL, HOBO_POSTGRES_LIVE_TARGET_URL naming two servers, without passwords)`,
	() => {
		const databases: HostedDatabase[] = [];

		const create = async (url: string | undefined, ref: string) => {
			const server = String(url);
			const password = await session.resolve(
				ref,
				`postgres://${new URL(server).host}`,
			);
			const database = await createHostedDatabase(
				hostedServerUrl(server, password),
			);
			databases.unshift(database);
			return database;
		};
		let source: HostedDatabase;
		let target: HostedDatabase;

		beforeAll(async () => {
			source = await create(live.source, SOURCE_REF);
			target = await create(live.target, TARGET_REF);
		}, 120_000);

		afterAll(async () => {
			const failures: string[] = [];
			for (const database of databases)
				await database.drop().catch((error: Error) => {
					failures.push(`${database.name}: ${error.name}`);
				});
			expect(failures).toEqual([]);
		}, 300_000);

		it("moves datasets between the two servers by logical replication", async () => {
			const servers = {
				source: await source.identity(),
				target: await target.identity(),
			};
			expect(servers.source.cluster).not.toBe(servers.target.cluster);
			const results = await replicateBetween(source, target, now);
			expect(results.map(({ caseId, status }) => ({ caseId, status }))).toEqual(
				NATIVE_CONFORMANCE_CASE_IDS.map((caseId) => ({
					caseId,
					status: "pass",
				})),
			);
			expect(await source.replicationObjects()).toEqual([]);
			expect(await target.replicationObjects()).toEqual([]);
			console.info(
				JSON.stringify({
					evidence: "hosted-postgres-replication",
					checkedAt: now,
					servers,
					passed: results.map(({ caseId }) => caseId),
				}),
			);
		}, 1_800_000);

		it("quarantines a poison event once in the store hobo cd opens", async () => {
			const { first, reopened } = await foldPoisonTwice(source, now);
			const types = ["hosted.Poison", "hosted.Applied", "hosted.Quarantined"];
			expect(first).toMatchObject({
				applied: 1,
				quarantined: [{ offendingSeq: 1, quarantineSeq: 3, reason: "poison" }],
				types,
			});
			expect(reopened).toEqual({ applied: 1, quarantined: [], types });
		}, 120_000);
	},
);
