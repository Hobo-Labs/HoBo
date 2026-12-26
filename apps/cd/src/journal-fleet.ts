import {
	ClaimStoreUnavailableError,
	familySettings,
	type OpenedSecretStore,
	OwnerStoreOperationUncertainError,
	supportsAtomicOwnerClaim,
	withPreparedStoreWriteLock,
	withStoreWriteLock,
} from "@hobo/ci";

import { cdJournalContinuity } from "./continuity.js";
import { CD_JOURNAL_MEMBER_PLANS } from "./fleet-plans.js";

// `hobo cd up` provisions the CD journal's fleet: the members its continuity
// policy asks for (a writer and `standbys` standbys) and one witness, which
// holds the register's majority vote and the scheduled backups.
//
// Each member is a database a provisioner creates (Neon Claimable Postgres by
// default: no account, nothing to sign up for). Its connection string goes
// straight into the owner's secret store, at the entry the CD runtime reads
// (`HOBO_CD_POSTGRES_URL_<ID>`), with its claim link beside it
// (`HOBO_CD_POSTGRES_CLAIM_<ID>`), so it never passes through a page, a file
// or a result. The fleet's roster, member ids with their plans, is kept as a
// non-secret setting (`HOBO_CD_SETTINGS`), so a destroyed devbox runs the
// same fleet after signing in.
//
// Idempotent and resumable: an entry the store already holds is kept, so a
// re-run creates only what an interrupted run did not, and a complete fleet
// creates nothing. With several provisioners, members go round-robin across
// them for vendor spread.

export const JOURNAL_FLEET_SETTING = "HOBO_CD_POSTGRES_FLEET";
export const JOURNAL_WITNESS_SETTING = "HOBO_CD_POSTGRES_WITNESSES";

export type JournalMemberClaim =
	| { readonly state: "unclaimed"; readonly claimUrl: string }
	| { readonly state: "claimed" }
	| { readonly state: "unavailable"; readonly detail: string };

export interface JournalMemberProvisioner {
	readonly plan: string;
	readonly requiredOwnerStoreCapability?: "atomic-create";
	create(input: {
		readonly member: string;
		readonly idempotencyKey: string;
		readonly store: OpenedSecretStore;
	}): Promise<{
		readonly connectionString: string;
		readonly claimUrl?: string;
	}>;
	readonly claimAdvice?: string;
	renewClaimLink?(input: {
		readonly idempotencyKey: string;
		readonly store: OpenedSecretStore;
	}): Promise<JournalMemberClaim | undefined>;
}

export type JournalFleetMember = Readonly<{ id: string; plan: string }>;

export type JournalFleetLayout = Readonly<{
	members: readonly JournalFleetMember[];
	witnesses: readonly JournalFleetMember[];
}>;

export function journalMemberUrlEntry(id: string): string {
	return `HOBO_CD_POSTGRES_URL_${id.toUpperCase().replaceAll("-", "_")}`;
}

export function journalMemberClaimEntry(id: string): string {
	return `HOBO_CD_POSTGRES_CLAIM_${id.toUpperCase().replaceAll("-", "_")}`;
}

/** The members and witness the journal's policy asks for, spread across the provisioners. */
export function journalFleetLayout(
	provisioners: readonly JournalMemberProvisioner[],
): JournalFleetLayout {
	if (provisioners.length === 0)
		throw new Error("the journal fleet needs at least one provisioner");
	const count = 1 + cdJournalContinuity().standbys;
	const planAt = (index: number) =>
		provisioners[index % provisioners.length]?.plan ?? "";
	return {
		members: Array.from({ length: count }, (_, index) => ({
			id: `journal-${index + 1}`,
			plan: planAt(index),
		})),
		witnesses: [{ id: "journal-witness", plan: planAt(count) }],
	};
}

const entry = (member: JournalFleetMember) => `${member.id}:${member.plan}`;
const MEMBER_ID = /^[a-z][a-z0-9-]{0,39}$/u;

export class JournalFleetSettingsError extends Error {
	constructor(reason: "invalid" | "incomplete") {
		super(`The saved journal fleet is ${reason}.`);
		this.name = "JournalFleetSettingsError";
	}
}

function parseEntries(text: string | undefined): readonly JournalFleetMember[] {
	return (text ?? "")
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part !== "")
		.map((part) => {
			const [id = "", plan = "", ...rest] = part.split(":");
			if (!MEMBER_ID.test(id) || plan === "" || rest.length > 0)
				throw new JournalFleetSettingsError("invalid");
			return { id, plan };
		});
}

function checkedLayout(layout: JournalFleetLayout): JournalFleetLayout {
	const all = [...layout.members, ...layout.witnesses];
	if (layout.members.length === 0 || layout.witnesses.length === 0)
		throw new JournalFleetSettingsError("incomplete");
	if (new Set(all.map((member) => member.id)).size !== all.length)
		throw new JournalFleetSettingsError("invalid");
	for (const member of all)
		if (!Object.hasOwn(CD_JOURNAL_MEMBER_PLANS, member.plan))
			throw new JournalFleetSettingsError("invalid");
	return layout;
}

function savedLayout(
	settings: Readonly<Record<string, string>>,
): JournalFleetLayout | undefined {
	const members = settings[JOURNAL_FLEET_SETTING];
	const witnesses = settings[JOURNAL_WITNESS_SETTING];
	if (members === undefined && witnesses === undefined) return undefined;
	if (members === undefined || witnesses === undefined)
		throw new JournalFleetSettingsError("incomplete");
	return checkedLayout({
		members: parseEntries(members),
		witnesses: parseEntries(witnesses),
	});
}

export type JournalFleetStep = Readonly<{
	id: "cd-journal";
	outcome: "created" | "unchanged" | "would-create";
	detail: string;
}>;

async function holds(store: OpenedSecretStore, name: string): Promise<boolean> {
	const read = await store.port.access(name);
	if (read.status === "ok") return Boolean(read.material);
	if (read.code === "secret-not-found") return false;
	throw new Error(`Cannot read the journal setting ${name}.`);
}

const operationKey = (member: JournalFleetMember) =>
	`hobo-cd-journal:${member.id}`;

type RenewedClaims = Readonly<{
	unclaimed: readonly JournalFleetMember[];
	claimed: readonly JournalFleetMember[];
	unavailable: readonly (JournalFleetMember & { readonly detail: string })[];
}>;

async function renewClaimLinks(
	store: OpenedSecretStore,
	provisioners: readonly JournalMemberProvisioner[],
	members: readonly JournalFleetMember[],
): Promise<RenewedClaims> {
	const renewed = {
		unclaimed: [] as JournalFleetMember[],
		claimed: [] as JournalFleetMember[],
		unavailable: [] as (JournalFleetMember & { detail: string })[],
	};
	const renewable = members.flatMap((member) => {
		const provisioner = provisioners.find(({ plan }) => plan === member.plan);
		return provisioner?.renewClaimLink === undefined
			? []
			: [{ member, provisioner }];
	});
	if (renewable.length === 0) return renewed;
	await withStoreWriteLock(store, async () => {
		for (const { member, provisioner } of renewable) {
			const claim = await provisioner
				.renewClaimLink?.({ idempotencyKey: operationKey(member), store })
				.catch(() => ({
					state: "unavailable" as const,
					detail: "the provider did not confirm one, so run hobo cd up again",
				}));
			if (claim === undefined) continue;
			if (claim.state === "unavailable") {
				renewed.unavailable.push({ ...member, detail: claim.detail });
				continue;
			}
			renewed[claim.state].push(member);
			if (claim.state !== "unclaimed") continue;
			try {
				await store.port.put(
					journalMemberClaimEntry(member.id),
					claim.claimUrl,
				);
			} catch {
				throw new OwnerStoreOperationUncertainError();
			}
		}
	});
	return renewed;
}

function claimSentences(
	store: OpenedSecretStore,
	provisioners: readonly JournalMemberProvisioner[],
	{ unclaimed, claimed, unavailable }: RenewedClaims,
): readonly string[] {
	const entries = (
		members: readonly JournalFleetMember[],
		name: (id: string) => string,
	) => members.map(({ id }) => name(id)).join(", ");
	const advice = provisioners.flatMap(({ plan, claimAdvice }) =>
		claimAdvice !== undefined &&
		[...unclaimed, ...claimed].some((member) => member.plan === plan)
			? [claimAdvice]
			: [],
	);
	return [
		...(unclaimed.length === 0
			? []
			: [
					`Claim each unclaimed database to keep it (it expires otherwise): the links are in ${store.id} under ${entries(unclaimed, journalMemberClaimEntry)}.`,
				]),
		...(claimed.length === 0
			? []
			: [
					`Already claimed: ${claimed.map(({ id }) => id).join(", ")}. Each needs its current connection string under ${entries(claimed, journalMemberUrlEntry)}.`,
				]),
		...unavailable.map(
			({ id, detail }) => `No new claim link for ${id}: ${detail}.`,
		),
		...advice,
	];
}

export async function prepareJournalFleet(input: {
	readonly store: OpenedSecretStore;
	readonly provisioners: readonly JournalMemberProvisioner[];
	readonly whatIf?: boolean;
}): Promise<JournalFleetStep> {
	const { store } = input;
	const settings = familySettings(store, "cd");
	const inspect = async () => {
		const saved = await settings.read();
		const layout =
			savedLayout(saved) ??
			checkedLayout(journalFleetLayout(input.provisioners));
		const all = [...layout.members, ...layout.witnesses];
		const missing: JournalFleetMember[] = [];
		for (const member of all)
			if (!(await holds(store, journalMemberUrlEntry(member.id))))
				missing.push(member);
		return {
			saved,
			layout,
			missing,
			roster: `${layout.members.map(entry).join(", ")}; witness ${layout.witnesses.map(entry).join(", ")}`,
			unchangedSettings: saved[JOURNAL_FLEET_SETTING] !== undefined,
		};
	};
	const initial = await inspect();
	const settled = async (
		state: Awaited<ReturnType<typeof inspect>>,
		created: readonly JournalFleetMember[],
		linked: readonly JournalFleetMember[],
	): Promise<JournalFleetStep> => {
		const fresh = new Set(linked.map(({ id }) => id));
		const renewed = await renewClaimLinks(
			store,
			input.whatIf ? [] : input.provisioners,
			[...state.layout.members, ...state.layout.witnesses].filter(
				({ id }) => !fresh.has(id),
			),
		);
		const claims = claimSentences(store, input.provisioners, {
			...renewed,
			unclaimed: [...linked, ...renewed.unclaimed],
		});
		return {
			id: "cd-journal",
			outcome: created.length > 0 ? "created" : "unchanged",
			detail: `fleet ${state.roster}; connection strings in ${store.id}${claims.length === 0 ? "" : `. ${claims.join(" ")}`}`,
		};
	};
	if (initial.missing.length === 0 && initial.unchangedSettings)
		return settled(initial, [], []);
	if (input.whatIf)
		return {
			id: "cd-journal",
			outcome: "would-create",
			detail: `would create ${initial.missing.map((member) => member.id).join(", ") || "nothing"} and keep the fleet ${initial.roster} in ${store.id}`,
		};
	type FleetState = Awaited<ReturnType<typeof inspect>>;
	type FleetWrite = {
		readonly state: FleetState;
		readonly operations: readonly {
			readonly member: JournalFleetMember;
			readonly provisioner: JournalMemberProvisioner;
		}[];
	};
	type FleetOutcome = {
		readonly kind: "unchanged" | "completed";
		readonly state: FleetState;
		readonly linked: readonly JournalFleetMember[];
	};
	const outcome = await withPreparedStoreWriteLock<FleetWrite, FleetOutcome>(
		store,
		async () => {
			const state = await inspect();
			if (state.missing.length === 0 && state.unchangedSettings)
				return {
					kind: "completed",
					result: { kind: "unchanged", state, linked: [] } as const,
				} as const;
			const operations = state.missing.map((member) => {
				const provisioner = input.provisioners.find(
					(candidate) => candidate.plan === member.plan,
				);
				if (provisioner === undefined)
					throw new Error(
						`no provisioner here creates ${member.plan} databases for ${member.id}`,
					);
				if (
					provisioner.requiredOwnerStoreCapability === "atomic-create" &&
					!supportsAtomicOwnerClaim(store)
				)
					throw new ClaimStoreUnavailableError();
				return { member, provisioner };
			});
			return { kind: "write", value: { state, operations } } as const;
		},
		async ({ state, operations }) => {
			const linked: JournalFleetMember[] = [];
			try {
				for (const { member, provisioner } of operations) {
					const created = await provisioner.create({
						member: member.id,
						idempotencyKey: operationKey(member),
						store,
					});
					if (!/^postgres(ql)?:\/\//u.test(created.connectionString))
						throw new Error(
							`the ${member.plan} database for ${member.id} came back without a PostgreSQL connection string`,
						);
					if (created.claimUrl !== undefined) {
						await store.port.put(
							journalMemberClaimEntry(member.id),
							created.claimUrl,
						);
						linked.push(member);
					}
					await store.port.put(
						journalMemberUrlEntry(member.id),
						created.connectionString,
					);
				}
				const latest = await settings.read();
				await settings.write({
					...latest,
					[JOURNAL_FLEET_SETTING]: state.layout.members.map(entry).join(","),
					[JOURNAL_WITNESS_SETTING]: state.layout.witnesses
						.map(entry)
						.join(","),
				});
				return { kind: "completed", state, linked } as const;
			} catch {
				throw new OwnerStoreOperationUncertainError();
			}
		},
	);
	return settled(
		outcome.state,
		outcome.kind === "unchanged" ? [] : outcome.state.missing,
		outcome.linked,
	);
}

/**
 * The journal fleet's settings and secret reader for the CD runtime: the
 * fleet's roster as the non-secret settings it parses, and its connection
 * strings read from the store when the journal opens.
 */
export async function journalFleetRuntime(store: OpenedSecretStore): Promise<{
	readonly env: Readonly<Record<string, string>>;
	readonly readSecret: (entry: string) => Promise<string | undefined>;
}> {
	const saved = await familySettings(store, "cd").read();
	savedLayout(saved);
	return {
		env: Object.fromEntries(
			[JOURNAL_FLEET_SETTING, JOURNAL_WITNESS_SETTING].flatMap((name) => {
				const value = saved[name];
				return value === undefined ? [] : [[name, value]];
			}),
		),
		readSecret: async (name) => {
			const read = await store.port.access(name);
			return read.status === "ok" && read.material ? read.material : undefined;
		},
	};
}
