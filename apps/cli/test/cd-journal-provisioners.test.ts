import type { OpenedSecretStore } from "@hobo/ci";
import { must } from "@hobo/core/total-access";
import { createMemorySecretsPort } from "@hobo/identity-core";
import {
	createOnePasswordSecretsPort,
	type OnePasswordItem,
	type OnePasswordSdkClient,
	onePasswordBinding,
} from "@hobo/secrets-1password";
import {
	type BitwardenSdkClient,
	type BitwardenSecret,
	bitwardenBinding,
	createBitwardenSecretsPort,
} from "@hobo/secrets-bitwarden";
import {
	createInfisicalClient,
	createInfisicalSecretsPort,
	oidcAuth,
	parseInfisicalBinding,
} from "@hobo/secrets-infisical";
import { describe, expect, it, vi } from "vitest";

import { neonJournalProvisioner } from "../src/cd-journal-provisioners.js";
import { secretStoreClaims } from "../src/secret-store-claims.js";
import { fakeClaimableNeon } from "./support/claimable-neon.js";
import { infisicalClaimStore } from "./support/infisical-claim-store.js";

function memoryStore(): OpenedSecretStore {
	return {
		id: "infisical",
		port: createMemorySecretsPort({ id: "memory" }),
		reference: (name) => `infisical://proj/prod/hobo-cd/${name}`,
	};
}

function secretsManager() {
	const secrets = new Map<string, BitwardenSecret>();
	let clock = Date.parse("2026-12-07T00:00:00Z");
	let ids = 0;
	const client: BitwardenSdkClient = {
		secrets: () => ({
			list: async (organizationId) => ({
				data: [...secrets.values()].map(({ id, key }) => ({
					id,
					key,
					organizationId,
				})),
			}),
			get: async (id) => {
				const secret = secrets.get(id);
				if (secret === undefined) throw new Error("secret not found");
				return secret;
			},
			create: async (organizationId, key, value, note, projectIds) => {
				clock += 1000;
				ids += 1;
				const at = new Date(clock).toISOString();
				const secret: BitwardenSecret = {
					id: `00000000-0000-4000-8000-${String(ids).padStart(12, "0")}`,
					key,
					value,
					note,
					organizationId,
					projectId: projectIds[0] ?? null,
					revisionDate: at,
					creationDate: at,
				};
				secrets.set(secret.id, secret);
				return secret;
			},
			update: async (organizationId, id, key, value, note, projectIds) => {
				clock += 1000;
				const secret: BitwardenSecret = {
					id,
					key,
					value,
					note,
					organizationId,
					projectId: projectIds[0] ?? null,
					revisionDate: new Date(clock).toISOString(),
					creationDate: secrets.get(id)?.creationDate ?? null,
				};
				secrets.set(id, secret);
				return secret;
			},
			delete: async (deleted) => {
				for (const id of deleted) secrets.delete(id);
				return { data: deleted.map((id) => ({ id, error: null })) };
			},
		}),
	};
	return { client, secrets };
}

function onePasswordVault() {
	const items = new Map<
		string,
		Readonly<{ item: OnePasswordItem; createdAt: string }>
	>();
	let clock = Date.parse("2026-12-07T00:00:00Z");
	let ids = 0;
	const stored = (vaultId: string, id: string) => {
		const entry = items.get(id);
		if (entry === undefined || entry.item.vaultId !== vaultId)
			throw new Error("item not found");
		return entry;
	};
	const client: OnePasswordSdkClient = {
		items: {
			list: async (vaultId) =>
				[...items.values()]
					.filter(({ item }) => item.vaultId === vaultId)
					.map(({ item, createdAt }) => ({
						id: item.id,
						title: item.title,
						vaultId,
						createdAt,
					})),
			get: async (vaultId, id) => structuredClone(stored(vaultId, id).item),
			create: async ({ category, vaultId, title, fields }) => {
				clock += 1000;
				ids += 1;
				const item: OnePasswordItem = {
					id: `item${String(ids).padStart(22, "0")}`,
					title,
					category,
					vaultId,
					fields: structuredClone(fields),
					version: 1,
				};
				items.set(item.id, { item, createdAt: new Date(clock).toISOString() });
				return structuredClone(item);
			},
			put: async (item) => {
				const entry = stored(item.vaultId, item.id);
				const updated = {
					...structuredClone(item),
					version: entry.item.version + 1,
				};
				items.set(item.id, { ...entry, item: updated });
				return structuredClone(updated);
			},
			delete: async (vaultId, id) => {
				stored(vaultId, id);
				items.delete(id);
			},
		},
	};
	return client;
}

const fixtureClaims = (store: OpenedSecretStore) =>
	secretStoreClaims(store, {
		prefix: "HOBO_CD_JOURNAL_PROJECT_",
		allowFixture: true,
	});

async function expectOneDatabase(machine: () => OpenedSecretStore) {
	const neon = fakeClaimableNeon();
	const provisioner = neonJournalProvisioner(neon.fetch);
	const input = {
		member: "journal-1",
		idempotencyKey: "hobo-cd-journal:journal-1",
	};
	const attempts = await Promise.allSettled([
		provisioner.create({ ...input, store: machine() }),
		provisioner.create({ ...input, store: machine() }),
	]);
	for (const result of attempts)
		if (result.status === "rejected")
			expect(result.reason).not.toMatchObject({
				name: "ClaimStoreUnavailableError",
			});
	expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
	expect(neon.registrations()).toBe(1);
	const again = await provisioner.create({ ...input, store: machine() });
	expect(again.connectionString).toBe(neon.projects[0]?.databaseUrl);
}

describe("the CD journal provisioner", () => {
	it("does not create an anonymous database without a durable atomic claim", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>();
		const provisioner = neonJournalProvisioner(fetch);
		const withoutCreateOnly: OpenedSecretStore = {
			...memoryStore(),
			port: { ...createMemorySecretsPort(), createOnly: undefined },
		};
		for (const store of [memoryStore(), withoutCreateOnly]) {
			const attempts = await Promise.allSettled([
				provisioner.create({
					member: "journal-1",
					idempotencyKey: "hobo-cd-journal:journal-1",
					store,
				}),
				provisioner.create({
					member: "journal-1",
					idempotencyKey: "hobo-cd-journal:journal-1",
					store,
				}),
			]);
			for (const result of attempts) {
				expect(result.status).toBe("rejected");
				if (result.status === "rejected")
					expect(String(result.reason)).toMatch(/durable.*atomic/i);
			}
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("guards journal creates with an Infisical store", async () => {
		const jwt = "fixture-header.fixture-payload.fixture-signature";
		const infisical = infisicalClaimStore({ identityId: "deploy-id", jwt });
		const machine = (): OpenedSecretStore => ({
			id: "infisical",
			port: createInfisicalSecretsPort({
				client: createInfisicalClient({
					binding: parseInfisicalBinding({
						siteUrl: "https://infisical.example.test",
						projectId: "proj-1",
						environment: "prod",
						secretPath: "/hobo-cd",
					}),
					auth: oidcAuth({ identityId: "deploy-id", jwt: async () => jwt }),
					fetch: infisical.fetch,
					sleep: async () => {},
				}),
			}),
			reference: (name) => `infisical://proj-1/prod/hobo-cd/${name}`,
		});
		await expectOneDatabase(machine);
		expect([...infisical.values.keys()]).toEqual([
			"HOBO_CD_JOURNAL_PROJECT_HOBO_CD_JOURNAL_JOURNAL_1_1",
			"HOBO_CD_JOURNAL_PROJECT_HOBO_CD_JOURNAL_JOURNAL_1_1_RESULT",
		]);
	});

	it("guards journal creates with a 1Password store", async () => {
		const binding = onePasswordBinding({
			vaultId: "abcdefghijklmnopqrstuvwxyz",
			authMode: "service-account",
		});
		const client = onePasswordVault();
		await expectOneDatabase(() => ({
			id: "1password",
			port: createOnePasswordSecretsPort({ client, binding }),
			reference: (name) => `op://fixture/${name}`,
		}));
	});

	it("guards journal creates with a Bitwarden Secrets Manager store", async () => {
		const manager = secretsManager();
		const binding = bitwardenBinding({
			organizationId: "11111111-1111-4111-8111-111111111111",
			projectId: "22222222-2222-4222-8222-222222222222",
		});
		const store: OpenedSecretStore = {
			id: "bitwarden",
			port: createBitwardenSecretsPort({ client: manager.client, binding }),
			reference: (name) => `bitwarden://fixture/${name}`,
		};
		const neon = fakeClaimableNeon();
		const provisioner = neonJournalProvisioner(neon.fetch);
		const input = {
			member: "journal-1",
			idempotencyKey: "hobo-cd-journal:journal-1",
			store,
		};
		const attempts = await Promise.allSettled([
			provisioner.create(input),
			provisioner.create(input),
		]);
		expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
		for (const result of attempts)
			if (result.status === "rejected")
				expect(result.reason).not.toMatchObject({
					name: "ClaimStoreUnavailableError",
				});
		expect(neon.registrations()).toBe(1);
		const again = await provisioner.create(input);
		expect(again.connectionString).toBe(neon.projects[0]?.databaseUrl);
	});

	it("creates once under a claim in the owner's store, and adopts on a re-run", async () => {
		const store = memoryStore();
		const neon = fakeClaimableNeon();
		const provisioner = neonJournalProvisioner(neon.fetch, fixtureClaims);
		const input = {
			member: "journal-1",
			idempotencyKey: "hobo-cd-journal:journal-1",
			store,
		};
		const attempts = await Promise.allSettled([
			provisioner.create(input),
			provisioner.create(input),
		]);
		expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
		expect(neon.registrations()).toBe(1);
		const claim = await store.port.access(
			"HOBO_CD_JOURNAL_PROJECT_HOBO_CD_JOURNAL_JOURNAL_1_1_RESULT",
		);
		expect(
			claim.status === "ok" && JSON.parse(claim.material ?? "{}"),
		).toMatchObject({
			state: "created",
			allocation: { identity: { projectId: neon.projects[0]?.id } },
		});
		const again = await provisioner.create(input);
		expect(again.connectionString).toBe(neon.projects[0]?.databaseUrl);
		expect(neon.registrations()).toBe(1);
	});

	it("tries again after a definite failure, under a new attempt", async () => {
		const store = memoryStore();
		let first = true;
		const neon = fakeClaimableNeon();
		const fetch: typeof globalThis.fetch = async (...request) => {
			if (first) {
				first = false;
				return new Response('{"message":"slow down"}', { status: 429 });
			}
			return neon.fetch(...request);
		};
		const provisioner = neonJournalProvisioner(fetch, fixtureClaims);
		const input = {
			member: "journal-2",
			idempotencyKey: "hobo-cd-journal:journal-2",
			store,
		};
		await expect(provisioner.create(input)).rejects.toThrow();
		await expect(provisioner.create(input)).resolves.toMatchObject({
			connectionString: expect.stringContaining("ep-fake-000001"),
		});
		const second = await store.port.access(
			"HOBO_CD_JOURNAL_PROJECT_HOBO_CD_JOURNAL_JOURNAL_2_2_RESULT",
		);
		expect(second.status).toBe("ok");
	});

	it("issues a new link for a project HoBo registered and says when it cannot", async () => {
		const store = memoryStore();
		const neon = fakeClaimableNeon();
		const provisioner = neonJournalProvisioner(neon.fetch, fixtureClaims);
		const input = { idempotencyKey: "hobo-cd-journal:journal-1", store };
		expect(await provisioner.renewClaimLink?.(input)).toBeUndefined();
		const first = await provisioner.create({ ...input, member: "journal-1" });
		const project = must(neon.projects[0], "project");
		const renewed = await provisioner.renewClaimLink?.(input);
		expect(renewed).toMatchObject({ state: "unclaimed" });
		expect(renewed).not.toMatchObject({ claimUrl: first.claimUrl });
		for (const [state, expected] of [
			["transferring", { state: "unavailable" }],
			["expired", { state: "unavailable" }],
			["reconciled", { state: "claimed" }],
		] as const) {
			project.state = state;
			expect(await provisioner.renewClaimLink?.(input)).toMatchObject(expected);
		}
		expect(neon.registrations()).toBe(1);
	});

	it("keeps a new database whose claim link could not be issued", async () => {
		const neon = fakeClaimableNeon();
		const provisioner = neonJournalProvisioner(
			async (input, init) =>
				String(input).endsWith("/claim")
					? Response.json({}, { status: 403 })
					: neon.fetch(input, init),
			fixtureClaims,
		);
		expect(
			await provisioner.create({
				member: "journal-1",
				idempotencyKey: "hobo-cd-journal:journal-1",
				store: memoryStore(),
			}),
		).toEqual({ connectionString: neon.projects[0]?.databaseUrl });
	});

	it("refuses colliding intent names instead of adopting another intent", async () => {
		const store = memoryStore();
		const first = fixtureClaims(store);
		const other = fixtureClaims(store);
		const claim = {
			key: "journal-a/b",
			state: "in-flight" as const,
			source: "hobo-cd",
			attemptedAtMs: 1,
		};
		expect(await first.claim(claim)).toBe(true);
		await expect(other.get("journal-a-b")).rejects.toThrow(/not valid/);
		await expect(other.claim({ ...claim, key: "journal-a-b" })).rejects.toThrow(
			/not valid/,
		);
	});

	it("does not disclose malformed stored material in a parse error", async () => {
		const store = memoryStore();
		await store.port.put(
			"HOBO_CD_JOURNAL_PROJECT_JOURNAL_1_1",
			"sensitive-malformed-claim-material",
		);
		await expect(fixtureClaims(store).get("journal-1")).rejects.toThrow(
			/^The provisioning claim is not valid\.$/u,
		);
	});

	it("cannot let an old claimant finish or overwrite a later attempt", async () => {
		const store = memoryStore();
		const first = fixtureClaims(store);
		const second = fixtureClaims(store);
		const claim = {
			key: "journal-1",
			state: "in-flight" as const,
			source: "hobo-cd",
			attemptedAtMs: 1,
		};
		expect(await first.claim(claim)).toBe(true);
		await first.settle({ ...claim, state: "failed" });
		expect(await second.claim({ ...claim, attemptedAtMs: 2 })).toBe(true);
		await expect(first.settle({ ...claim, state: "failed" })).rejects.toThrow(
			/No matching claim/,
		);
		await expect(first.claim(claim)).rejects.toThrow(/cannot reuse/);
		expect(await second.get(claim.key)).toMatchObject({
			state: "in-flight",
			attemptedAtMs: 2,
		});
	});

	it("refuses a claim entry that already holds a terminal outcome", async () => {
		const store = memoryStore();
		const terminal = {
			key: "journal-terminal",
			state: "failed",
			source: "hobo-cd",
			attemptedAtMs: 1,
		};
		await store.port.put(
			"HOBO_CD_JOURNAL_PROJECT_JOURNAL_TERMINAL_1",
			JSON.stringify(terminal),
		);
		await expect(fixtureClaims(store).get(terminal.key)).rejects.toThrow(
			/not valid/,
		);
	});
});
