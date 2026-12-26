import { familySettings, type OpenedSecretStore } from "@hobo/ci";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";

import {
	type JournalMemberProvisioner,
	journalFleetRuntime,
	journalMemberClaimEntry,
	journalMemberUrlEntry,
	prepareJournalFleet,
} from "../src/index.js";

function memoryStore(): OpenedSecretStore {
	return {
		id: "infisical",
		port: createMemorySecretsPort({ id: "memory" }),
		reference: (name) => `infisical://proj/prod/hobo-cd/${name}`,
	};
}

function serialStore(base: OpenedSecretStore): OpenedSecretStore {
	let pending: Promise<void> = Promise.resolve();
	return {
		...base,
		withWriteLock: <T>(operation: () => Promise<T>): Promise<T> => {
			const result = pending.then(operation);
			pending = result.then(
				() => undefined,
				() => undefined,
			);
			return result;
		},
	};
}

function fakeNeon(failOn?: string) {
	const created: string[] = [];
	const provisioner: JournalMemberProvisioner = {
		plan: "neon-claimable",
		async create({ member, idempotencyKey }) {
			if (member === failOn) throw new Error("the provider is unreachable");
			created.push(member);
			return {
				connectionString: `postgresql://u:p@${member}.neon.example/db`,
				claimUrl: `https://claim.example/${idempotencyKey}`,
			};
		},
	};
	return { provisioner, created };
}

describe("prepareJournalFleet", () => {
	it("keeps the store selection fixed while creating and recording the fleet", async () => {
		const base = memoryStore();
		let locked = false;
		const store: OpenedSecretStore = {
			...base,
			withWriteLock: async (operation) => {
				locked = true;
				try {
					return await operation();
				} finally {
					locked = false;
				}
			},
			port: {
				...base.port,
				put: async (name, value) => {
					expect(locked).toBe(true);
					return base.port.put(name, value);
				},
			},
		};
		const neon = fakeNeon();
		const provisioner: JournalMemberProvisioner = {
			...neon.provisioner,
			create: async (input) => {
				expect(locked).toBe(true);
				return neon.provisioner.create(input);
			},
		};
		await prepareJournalFleet({ store, provisioners: [provisioner] });
		expect(locked).toBe(false);
	});
	it("re-reads fleet state after acquiring the write lock", async () => {
		const base = memoryStore();
		const store: OpenedSecretStore = {
			...base,
			withWriteLock: async (operation) => {
				await base.port.put(
					journalMemberUrlEntry("journal-1"),
					"postgresql://existing.example/db",
				);
				await familySettings(base, "cd").write({ OTHER: "keep" });
				return operation();
			},
		};
		const neon = fakeNeon();
		await prepareJournalFleet({ store, provisioners: [neon.provisioner] });
		expect(neon.created).not.toContain("journal-1");
		expect(
			(await base.port.access(journalMemberUrlEntry("journal-1"))).material,
		).toBe("postgresql://existing.example/db");
		expect(await familySettings(base, "cd").read()).toMatchObject({
			OTHER: "keep",
		});
	});

	it("creates the members the journal's policy asks for and a witness, into the store", async () => {
		const store = memoryStore();
		const neon = fakeNeon();
		const step = await prepareJournalFleet({
			store,
			provisioners: [neon.provisioner],
		});
		expect(step.outcome).toBe("created");
		expect(neon.created).toEqual([
			"journal-1",
			"journal-2",
			"journal-3",
			"journal-witness",
		]);
		for (const member of neon.created) {
			const url = await store.port.access(journalMemberUrlEntry(member));
			expect(url.status === "ok" && url.material).toMatch(/^postgresql:/u);
			const claim = await store.port.access(journalMemberClaimEntry(member));
			expect(claim.status).toBe("ok");
		}
		expect(step.detail).not.toContain("postgresql://");
		expect(step.detail).not.toContain("claim.example");
		expect(step.detail).not.toContain("infisical://proj/");
		expect(await familySettings(store, "cd").read()).toMatchObject({
			HOBO_CD_POSTGRES_FLEET:
				"journal-1:neon-claimable,journal-2:neon-claimable,journal-3:neon-claimable",
			HOBO_CD_POSTGRES_WITNESSES: "journal-witness:neon-claimable",
		});
	});

	it("creates nothing on a re-run, and resumes an interrupted run", async () => {
		const store = memoryStore();
		const broken = fakeNeon("journal-3");
		await expect(
			prepareJournalFleet({ store, provisioners: [broken.provisioner] }),
		).rejects.toThrow(/uncertain outcome/u);
		expect(broken.created).toEqual(["journal-1", "journal-2"]);
		const resumed = fakeNeon();
		expect(
			(
				await prepareJournalFleet({
					store,
					provisioners: [resumed.provisioner],
				})
			).outcome,
		).toBe("created");
		expect(resumed.created).toEqual(["journal-3", "journal-witness"]);
		const again = fakeNeon();
		expect(
			(await prepareJournalFleet({ store, provisioners: [again.provisioner] }))
				.outcome,
		).toBe("unchanged");
		expect(again.created).toEqual([]);
	});

	it("renews the links of unclaimed members on a re-run and survives a provider that does not answer", async () => {
		const store = memoryStore();
		const neon = fakeNeon();
		await prepareJournalFleet({ store, provisioners: [neon.provisioner] });
		const renewals: string[] = [];
		const renewing: JournalMemberProvisioner = {
			...neon.provisioner,
			claimAdvice: "Links last 15 minutes.",
			async renewClaimLink({ idempotencyKey }) {
				renewals.push(idempotencyKey);
				if (idempotencyKey.endsWith("journal-2")) return { state: "claimed" };
				if (idempotencyKey.endsWith("journal-3")) throw new Error("no answer");
				if (idempotencyKey.endsWith("witness"))
					return { state: "unavailable", detail: "the project expired" };
				return {
					state: "unclaimed",
					claimUrl: "https://claim.example/renewed",
				};
			},
		};
		const planned = await prepareJournalFleet({
			store,
			provisioners: [renewing],
			whatIf: true,
		});
		expect(planned.outcome).toBe("unchanged");
		expect(renewals).toEqual([]);

		const step = await prepareJournalFleet({
			store,
			provisioners: [renewing],
		});
		expect(step.outcome).toBe("unchanged");
		expect(neon.created).toHaveLength(4);
		const link = async (member: string) =>
			(await store.port.access(journalMemberClaimEntry(member))).material;
		expect(await link("journal-1")).toBe("https://claim.example/renewed");
		expect(await link("journal-2")).toBe(
			"https://claim.example/hobo-cd-journal:journal-2",
		);
		expect(step.detail).toContain("Links last 15 minutes.");
		expect(step.detail).toContain(
			"No new claim link for journal-3: the provider did not confirm one",
		);
		expect(step.detail).toContain(
			"No new claim link for journal-witness: the project expired.",
		);
		expect(step.detail).toContain(
			"Already claimed: journal-2. Each needs its current connection string under HOBO_CD_POSTGRES_URL_JOURNAL_2.",
		);
		expect(step.detail).not.toContain("claim.example");

		await expect(
			prepareJournalFleet({
				store: {
					...store,
					port: {
						...store.port,
						put: async () => {
							throw new Error("the store did not answer");
						},
					},
				},
				provisioners: [renewing],
			}),
		).rejects.toThrow(/uncertain outcome/u);
	});

	it("asks again for the link of a new member that came back without one", async () => {
		const store = memoryStore();
		const step = await prepareJournalFleet({
			store,
			provisioners: [
				{
					plan: "neon-claimable",
					create: async ({ member }) => ({
						connectionString: `postgresql://${member}.example/db`,
					}),
					renewClaimLink: async ({ idempotencyKey }) =>
						idempotencyKey.endsWith("journal-1")
							? { state: "unclaimed", claimUrl: "https://claim.example/late" }
							: { state: "unavailable", detail: "no answer" },
				},
			],
		});
		expect(step.outcome).toBe("created");
		expect(step.detail).toContain("HOBO_CD_POSTGRES_CLAIM_JOURNAL_1.");
		expect(step.detail).toContain("No new claim link for journal-2: no answer");
	});

	it("keeps concurrent settings keys on an unlocked terminal store", async () => {
		const store = memoryStore();
		await familySettings(store, "cd").write({ HOBO_CD_KEEP: "yes" });
		let pendingKeys = 0;
		let release: () => void = () => undefined;
		const bothRecorded = new Promise<void>((resolve) => {
			release = resolve;
		});
		let record = Promise.resolve();
		const provisioner = (tag: "a" | "b"): JournalMemberProvisioner => {
			let once = true;
			return {
				plan: "neon-claimable",
				async create({ member }) {
					if (member === "journal-1" && once) {
						once = false;
						const run = record.then(async () => {
							const current = await familySettings(store, "cd").read();
							await familySettings(store, "cd").write({
								...current,
								[`HOBO_CD_FROM_${tag}`]: tag,
							});
						});
						record = run.then(
							() => undefined,
							() => undefined,
						);
						await run;
						pendingKeys += 1;
						if (pendingKeys === 2) release();
						await bothRecorded;
					}
					return {
						connectionString: `postgresql://${member}.example/db`,
						claimUrl: "https://example.invalid/claim",
					};
				},
			};
		};
		const steps = await Promise.all([
			prepareJournalFleet({ store, provisioners: [provisioner("a")] }),
			prepareJournalFleet({ store, provisioners: [provisioner("b")] }),
		]);
		expect(steps.every((step) => step.outcome === "created")).toBe(true);
		await expect(familySettings(store, "cd").read()).resolves.toMatchObject({
			HOBO_CD_KEEP: "yes",
			HOBO_CD_FROM_a: "a",
			HOBO_CD_FROM_b: "b",
			HOBO_CD_POSTGRES_FLEET: expect.stringContaining("journal-1"),
			HOBO_CD_POSTGRES_WITNESSES: expect.stringContaining("journal-witness"),
		});
	});

	it("reads the fleet after acquiring the shared write lock", async () => {
		const store = serialStore(memoryStore());
		const neon = fakeNeon();
		const steps = await Promise.all([
			prepareJournalFleet({ store, provisioners: [neon.provisioner] }),
			prepareJournalFleet({ store, provisioners: [neon.provisioner] }),
		]);
		expect(steps.map((step) => step.outcome)).toEqual(["created", "unchanged"]);
		expect(neon.created).toEqual([
			"journal-1",
			"journal-2",
			"journal-3",
			"journal-witness",
		]);
	});

	it("resumes a failed setup after taking the shared write lock", async () => {
		const store = serialStore(memoryStore());
		const neon = fakeNeon();
		let fail = true;
		const provisioner: JournalMemberProvisioner = {
			...neon.provisioner,
			create: async (input) => {
				if (input.member === "journal-2" && fail) {
					fail = false;
					throw new Error("provisioning interrupted");
				}
				return neon.provisioner.create(input);
			},
		};
		const results = await Promise.allSettled([
			prepareJournalFleet({ store, provisioners: [provisioner] }),
			prepareJournalFleet({ store, provisioners: [provisioner] }),
		]);
		expect(results[0]?.status).toBe("rejected");
		expect(results[1]?.status).toBe("fulfilled");
		expect(neon.created).toEqual([
			"journal-1",
			"journal-2",
			"journal-3",
			"journal-witness",
		]);
	});

	it.each([
		{ fleet: "", witnesses: "" },
		{ fleet: "journal-1:neon-claimable", witnesses: undefined },
		{ fleet: undefined, witnesses: "journal-witness:neon-claimable" },
		{
			fleet: "journal-1:neon-claimable:extra",
			witnesses: "journal-witness:neon-claimable",
		},
		{
			fleet: "Journal-1:neon-claimable",
			witnesses: "journal-witness:neon-claimable",
		},
		{
			fleet: "journal-1:constructor",
			witnesses: "journal-witness:neon-claimable",
		},
		{
			fleet: "journal-1:neon-claimable,journal-1:neon-claimable",
			witnesses: "journal-witness:neon-claimable",
		},
		{
			fleet: "journal-1:neon-claimable",
			witnesses: "journal-1:neon-claimable",
		},
	])("refuses an incomplete or invalid saved fleet", async (fixture) => {
		const store = memoryStore();
		const settings: Record<string, string> = {};
		if (fixture.fleet !== undefined)
			settings.HOBO_CD_POSTGRES_FLEET = fixture.fleet;
		if (fixture.witnesses !== undefined)
			settings.HOBO_CD_POSTGRES_WITNESSES = fixture.witnesses;
		await familySettings(store, "cd").write(settings);
		const neon = fakeNeon();
		for (const whatIf of [true, false])
			await expect(
				prepareJournalFleet({
					store,
					provisioners: [neon.provisioner],
					whatIf,
				}),
			).rejects.toThrow(/invalid|incomplete/u);
		await expect(journalFleetRuntime(store)).rejects.toThrow(
			/invalid|incomplete/u,
		);
		expect(neon.created).toEqual([]);
	});

	it("creates nothing under --what-if", async () => {
		const store = memoryStore();
		const neon = fakeNeon();
		const step = await prepareJournalFleet({
			store,
			provisioners: [neon.provisioner],
			whatIf: true,
		});
		expect(step.outcome).toBe("would-create");
		expect(neon.created).toEqual([]);
	});

	it("hands the CD runtime the fleet's settings and a reader for its connection strings", async () => {
		const store = memoryStore();
		await prepareJournalFleet({
			store,
			provisioners: [fakeNeon().provisioner],
		});
		const runtime = await journalFleetRuntime(store);
		expect(runtime.env.HOBO_CD_POSTGRES_FLEET).toContain("journal-1");
		expect(
			await runtime.readSecret(journalMemberUrlEntry("journal-1")),
		).toMatch(/^postgresql:/u);
	});
});
