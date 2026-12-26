import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@hobo/bindles";
import {
	claimDeployment,
	collectStream,
	createInProcessCredentialBroker,
	createInProcessExecutor,
	foldDeploymentOwnership,
	type PlannerRegistry,
	parseRecoveryEvidence,
} from "@hobo/control-plane";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	createYardClient,
	type YardDeployment,
	type YardSession,
} from "../src/index.js";
import {
	createFakeDelivery,
	fakeBuildManifestCodec,
} from "./cd-delivery-fakes.js";

const bindle = parseManifest({
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: { sessions: { type: "data.v1", port: "kv" } },
});

const registry: PlannerRegistry = {
	catalogHash: "sha256:test",
	providers: () => ["self"],
	definitions: () => [
		{
			port: "kv",
			id: "kv",
			providerId: "self",
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 1,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: () => ({ kind: "full" }),
		},
	],
};

const issuer = "https://id.example.com";
const deploymentId = "shop";

function session(name: string, from: string | null = issuer): YardSession {
	return {
		tenant: "acme",
		principal: { kind: "user", id: `user:${name}` },
		token: "session",
		issuedAt: "2026-12-01T00:00:00.000Z",
		...(from !== null && { issuer: from }),
	};
}

function yard(kind: YardDeployment["kind"]) {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-yard-owner-"));
	const store = createRuntimeLocalEventStore({ dataDir });
	onTestFinished(() => {
		store.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	const live = new Set<string>();
	const base = {
		store,
		registry,
		actorHost: createInMemoryActorHost(),
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "local",
				preview: async () => ({ summary: "one change", changes: 1 }),
				apply: async ({ resourceId }) => {
					live.add(resourceId);
					return {};
				},
				destroy: async ({ resourceId }) => {
					live.delete(resourceId);
				},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
	};
	const client = createYardClient({
		...base,
		deployment:
			kind === "cloud"
				? { kind }
				: {
						kind,
						cd: createFakeDelivery({
							store,
							registry,
							orchestrator: base,
							tenant: "acme",
						}).cd,
						buildManifest: fakeBuildManifestCodec,
					},
	});
	return {
		live,
		store,
		base,
		up: (as: YardSession, to?: string) =>
			client.up(bindle, {
				deploymentId,
				session: as,
				...(to !== undefined && { to }),
			}),
		teardown: (as: YardSession, recoveryEvidence = false) =>
			client.teardown(bindle, {
				deploymentId,
				session: as,
				...(recoveryEvidence && {
					recoveryEvidence: [
						parseRecoveryEvidence({
							resourceId: "sessions",
							statement: "waiver:test data",
						}),
					],
				}),
			}),
		deliveredResources: (as: YardSession) =>
			client.deliveredResources({ deploymentId, session: as }),
		teardownRecorded: (as: YardSession, evidence = true) =>
			client.teardownRecorded({
				deploymentId,
				session: as,
				...(evidence && {
					recoveryEvidence: [
						parseRecoveryEvidence({
							resourceId: "sessions",
							statement: "waiver:test data",
						}),
					],
				}),
			}),
		ownership: async () =>
			foldDeploymentOwnership(
				await collectStream(store, `deployment:${deploymentId}`),
			),
	};
}

describe.each(["cloud", "cd"] as const)(
	"a deployment on the %s lane",
	(kind) => {
		it.each([
			["another account", session("bob")],
			["the same name from another issuer", session("alice", "https://b.test")],
			["the same name without an issuer", session("alice", null)],
		])("is closed to %s", async (_, other) => {
			const { live, up, teardown, ownership } = yard(kind);
			const alice = session("alice");
			expect((await up(alice)).status).toBe("deployed");
			expect(await ownership()).toMatchObject({
				holder: alice.principal,
				holderIdentity: { issuer, tenant: "acme" },
			});

			await expect(up(other)).rejects.toThrow(
				"deployment belongs to a different principal",
			);
			expect(await teardown(other)).toEqual(await yard(kind).teardown(other));
			expect([...live]).toEqual(["sessions"]);

			expect((await up(alice)).status).toBe("deployed");
			expect((await teardown(alice, true)).result.status).toBe("destroyed");
			expect([...live]).toEqual([]);
		});

		it("is torn down from its record by its holder only, with evidence", async () => {
			const { live, up, deliveredResources, teardownRecorded } = yard(kind);
			const alice = session("alice");
			await up(alice);
			await expect(deliveredResources(session("bob"))).rejects.toThrow(
				"deployment belongs to a different principal",
			);
			expect(await deliveredResources(alice)).toEqual(
				kind === "cd" ? [{ name: "sessions", holdsData: true }] : [],
			);
			await expect(teardownRecorded(session("bob"))).rejects.toThrow(
				"deployment belongs to a different principal",
			);
			expect((await teardownRecorded(alice, false)).result).toMatchObject({
				status: "needs-human",
				destroyed: [],
				missingRecoveryEvidence: ["sessions"],
			});
			expect([...live]).toEqual(["sessions"]);
			expect((await teardownRecorded(alice)).result.status).toBe("destroyed");
			expect([...live]).toEqual([]);
			expect(await deliveredResources(alice)).toEqual([]);
			expect((await teardownRecorded(alice)).result).toMatchObject({
				status: "destroyed",
				destroyed: [],
			});
		});
	},
);

it("keeps a same-holder replacement created after the final recorded plan read", async () => {
	const { live, up, teardownRecorded, store, base } = yard("cloud");
	const alice = session("alice");
	expect((await up(alice)).status).toBe("deployed");
	let reads = 0;
	const worker = createYardClient({
		...base,
		deployment: { kind: "cloud" },
		store: {
			...store,
			async *read(stream, fromSeq) {
				yield* store.read(stream, fromSeq);
				if (stream === `deployment:${deploymentId}` && ++reads === 2) {
					expect((await teardownRecorded(alice)).result.status).toBe(
						"destroyed",
					);
					expect((await up(alice)).status).toBe("deployed");
				}
			},
		},
	});
	const { result } = await worker.teardownRecorded({
		deploymentId,
		session: alice,
		recoveryEvidence: [
			parseRecoveryEvidence({
				resourceId: "sessions",
				statement: "waiver:test data",
			}),
		],
	});
	expect(result).toMatchObject({ status: "needs-human", destroyed: [] });
	expect([...live]).toEqual(["sessions"]);
});

it("gives an anonymous CD deployment to the first account that deploys it", async () => {
	const { up, teardown, ownership } = yard("cd");
	const anonymous = session("anonymous", null);
	await up(anonymous);
	expect((await up(session("alice"))).status).toBe("deployed");
	expect(await ownership()).toMatchObject({
		holder: { id: "user:alice" },
		holderIdentity: { issuer, tenant: "acme" },
	});
	for (const other of [anonymous, session("bob")]) {
		await expect(up(other)).rejects.toThrow("different principal");
		expect((await teardown(other)).result.destroyed).toEqual([]);
	}
});

it("records no owner for a CD request that is refused", async () => {
	const { up, ownership } = yard("cd");
	const anonymous = session("anonymous", null);
	expect((await up(session("alice"), "typo")).status).toBe("rejected");
	expect(await ownership()).toEqual({});
	await up(anonymous);
	expect((await up(session("alice"), "typo")).status).toBe("rejected");
	expect((await up(anonymous)).status).toBe("deployed");
});

it("lets the account an anonymous CD deployment was offered to deploy it", async () => {
	const { store, up, ownership } = yard("cd");
	await up(session("anonymous", null));
	await claimDeployment(
		store,
		{ deploymentId, account: "carol" },
		{ tenant: "acme", actor: { kind: "user", id: "user:alice" } },
	);
	await expect(up(session("alice"))).rejects.toThrow("different principal");
	expect((await up(session("carol"))).status).toBe("deployed");
	expect(await ownership()).toMatchObject({ holder: { id: "user:carol" } });
});

it("records no claim for an agent that acts for a person", async () => {
	const { up, ownership } = yard("cd");
	const anonymous = session("anonymous", null);
	await up(anonymous);
	const agent = {
		...session("helper"),
		principal: {
			kind: "agent" as const,
			id: "helper",
			delegatedBy: { kind: "user" as const, id: "user:ada" },
		},
	};
	await expect(up(agent)).rejects.toThrow("different principal");
	expect((await ownership()).pendingClaimBy).toBeUndefined();
	expect((await up(anonymous)).status).toBe("deployed");
});

it("admits two first CD deploys by one account at the same time", async () => {
	const { up, ownership } = yard("cd");
	const alice = session("alice");
	const results = await Promise.all([up(alice), up(alice)]);
	expect(results.map(({ status }) => status)).toEqual(["deployed", "deployed"]);
	expect(await ownership()).toMatchObject({ holder: alice.principal });
});
