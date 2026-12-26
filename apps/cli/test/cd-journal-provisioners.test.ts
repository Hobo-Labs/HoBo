import { tmpdir } from "node:os";
import { prepareJournalFleet } from "@hobo/cd";
import type { OpenedSecretStore } from "@hobo/ci";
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

import { runJournalClaim } from "../src/cd-journal-claim-command.js";
import { neonJournalProvisioner } from "../src/cd-journal-provisioners.js";
import { secretStoreClaims } from "../src/secret-store-claims.js";
import {
	fakeNeonApi,
	NEON_FIXTURE_CLAIM,
	NEON_FIXTURE_CONNECTION,
} from "./support/fake-neon.js";
import { infisicalClaimStore } from "./support/infisical-claim-store.js";

// Neon Claimable Postgres has no server-side idempotency: a second create is a
// second anonymous database, and its credential is lost. The provisioner
// creates only after an atomic claim in the owner's store.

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
		prefix: "HOBO_CD_JOURNAL_CLAIM_",
		allowFixture: true,
	});

async function expectOneDatabase(machine: () => OpenedSecretStore) {
	const { fetch, creates } = fakeNeonApi();
	const provisioner = neonJournalProvisioner(fetch);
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
	expect(creates()).toBe(1);
	const again = await provisioner.create({ ...input, store: machine() });
	expect(again.connectionString).toBe(NEON_FIXTURE_CONNECTION);
	expect(again.expiresAtMs).toBeGreaterThan(Date.now());
}

describe("the CD journal provisioner", () => {
	it("does not create an anonymous database without a durable atomic claim", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>();
		const provisioner = neonJournalProvisioner(fetch);
		// A fixture store, or a real one without an atomic create, holds no claim.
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
			"HOBO_CD_JOURNAL_CLAIM_HOBO_CD_JOURNAL_JOURNAL_1_1",
			"HOBO_CD_JOURNAL_CLAIM_HOBO_CD_JOURNAL_JOURNAL_1_1_RESULT",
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
		const { fetch, creates } = fakeNeonApi();
		const provisioner = neonJournalProvisioner(fetch);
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
		expect(creates()).toBe(1);
		const again = await provisioner.create(input);
		expect(again.connectionString).toBe(NEON_FIXTURE_CONNECTION);
	});

	it("creates once under a claim in the owner's store, and adopts on a re-run", async () => {
		const store = memoryStore();
		const { fetch, creates } = fakeNeonApi();
		const provisioner = neonJournalProvisioner(fetch, fixtureClaims);
		const input = {
			member: "journal-1",
			idempotencyKey: "hobo-cd-journal:journal-1",
			store,
		};
		// Two machines at once: one claim, one database.
		const attempts = await Promise.allSettled([
			provisioner.create(input),
			provisioner.create(input),
		]);
		expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
		expect(creates()).toBe(1);
		const claim = await store.port.access(
			"HOBO_CD_JOURNAL_CLAIM_HOBO_CD_JOURNAL_JOURNAL_1_1_RESULT",
		);
		expect(
			claim.status === "ok" && JSON.parse(claim.material ?? "{}"),
		).toMatchObject({
			state: "created",
		});
		// A later run adopts the database it made instead of creating another.
		const again = await provisioner.create(input);
		expect(again.connectionString).toBe(NEON_FIXTURE_CONNECTION);
		expect(creates()).toBe(1);
	});

	it("puts a claim link in the store for a member it created, and only for that one", async () => {
		const store = memoryStore();
		const { fetch, creates } = fakeNeonApi();
		const provisioners = [neonJournalProvisioner(fetch, fixtureClaims)];
		const claim = (member: string) =>
			runJournalClaim(
				["claim", member],
				{ env: {}, cwd: tmpdir() },
				{ openStore: async () => store, provisioners },
			);
		expect(await claim("journal-1")).toMatchObject({
			ok: false,
			code: "HOBO_CD_JOURNAL_NOT_CLAIMABLE",
		});
		await prepareJournalFleet({ store, provisioners });
		const before = creates();
		const claimed = await claim("journal-1");
		expect(claimed).toMatchObject({
			ok: true,
			code: "HOBO_CD_JOURNAL_CLAIM",
			data: {
				linkEntry: "HOBO_CD_POSTGRES_CLAIM_JOURNAL_1",
				connectionEntry: "HOBO_CD_POSTGRES_URL_JOURNAL_1",
			},
		});
		expect(JSON.stringify(claimed)).not.toContain(NEON_FIXTURE_CLAIM);
		expect(
			await store.port.access("HOBO_CD_POSTGRES_CLAIM_JOURNAL_1"),
		).toMatchObject({ status: "ok", material: NEON_FIXTURE_CLAIM });
		expect(creates()).toBe(before);
		const [provisioner] = provisioners;
		await expect(
			provisioner?.issueClaimLink?.({
				idempotencyKey: "hobo-cd-journal:unknown",
				store,
			}),
		).rejects.toThrow("no record of HoBo creating this database");
	});

	it("asks the owner to sign in when no sign-in is saved, and signs out", async () => {
		const { fetch } = fakeNeonApi();
		const provisioners = [neonJournalProvisioner(fetch, fixtureClaims)];
		const signOut = vi.fn(async () => ({ signedOut: true as const }));
		const store = { ...memoryStore(), signOut };
		await prepareJournalFleet({ store, provisioners });
		const claim = (opened: OpenedSecretStore | undefined) =>
			runJournalClaim(
				["claim", "journal-1"],
				{ env: {}, cwd: tmpdir() },
				{
					openStore: async () => undefined,
					provisioners,
					signIn: async () => ({
						kind: "owner",
						owner: {
							id: "infisical",
							chosen: true,
							missing: [],
							handOffSignIn: undefined,
							opened,
							infisicalFolder: undefined,
							unopened: undefined,
							stage: async () => {
								throw new Error("a claim link needs no setup page");
							},
						},
					}),
				},
			);
		expect(await claim(store)).toMatchObject({
			ok: true,
			code: "HOBO_CD_JOURNAL_CLAIM",
		});
		expect(signOut).toHaveBeenCalledOnce();
		expect(
			await store.port.access("HOBO_CD_POSTGRES_CLAIM_JOURNAL_1"),
		).toMatchObject({ status: "ok", material: NEON_FIXTURE_CLAIM });
		expect(await claim(undefined)).toMatchObject({
			ok: false,
			code: "HOBO_CD_JOURNAL_STORE_SIGN_IN",
		});
	});

	it("tries again after a definite failure, under a new attempt", async () => {
		const store = memoryStore();
		let first = true;
		const { fetch } = fakeNeonApi(() => {
			if (!first) return undefined;
			first = false;
			return new Response('{"message":"slow down"}', { status: 429 });
		});
		const provisioner = neonJournalProvisioner(fetch, fixtureClaims);
		const input = {
			member: "journal-2",
			idempotencyKey: "hobo-cd-journal:journal-2",
			store,
		};
		await expect(provisioner.create(input)).rejects.toThrow();
		await expect(provisioner.create(input)).resolves.toMatchObject({
			connectionString: NEON_FIXTURE_CONNECTION,
		});
		const second = await store.port.access(
			"HOBO_CD_JOURNAL_CLAIM_HOBO_CD_JOURNAL_JOURNAL_2_2_RESULT",
		);
		expect(second.status).toBe("ok");
	});

	it("refuses colliding intent names instead of adopting another intent", async () => {
		const store = memoryStore();
		const first = fixtureClaims(store);
		const other = fixtureClaims(store);
		const claim = {
			key: "journal-a/b",
			state: "in-flight" as const,
			ref: "hobo-cd",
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
			"HOBO_CD_JOURNAL_CLAIM_JOURNAL_1_1",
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
			ref: "hobo-cd",
			attemptedAtMs: 1,
		};
		expect(await first.claim(claim)).toBe(true);
		await first.put({ ...claim, state: "failed" });
		expect(await second.claim({ ...claim, attemptedAtMs: 2 })).toBe(true);
		await expect(
			first.put({ ...claim, state: "created", identity: "old-db" }),
		).rejects.toThrow(/No matching claim/);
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
			state: "created",
			ref: "hobo-cd",
			attemptedAtMs: 1,
			identity: "terminal-db",
		};
		await store.port.put(
			"HOBO_CD_JOURNAL_CLAIM_JOURNAL_TERMINAL_1",
			JSON.stringify(terminal),
		);
		await expect(fixtureClaims(store).get(terminal.key)).rejects.toThrow(
			/not valid/,
		);
	});
});
