import {
	ClaimStoreUnavailableError,
	familySettings,
	type OpenedSecretStore,
	OwnerStoreOperationUncertainError,
	storeOwnershipRefusal,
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
// Idempotent and resumable: an entry the store already holds is kept, so a
// re-run creates only what an interrupted run did not, and a complete fleet
// creates nothing. With several provisioners, members go round-robin across
// them for vendor spread.

export const JOURNAL_FLEET_SETTING = "HOBO_CD_POSTGRES_FLEET";
export const JOURNAL_WITNESS_SETTING = "HOBO_CD_POSTGRES_WITNESSES";

export interface JournalMemberProvisioner {
	readonly plan: string;
	readonly requiredOwnerStoreCapability?: "atomic-create";
	create(input: {
		readonly member: string;
		readonly idempotencyKey: string;
		readonly store: OpenedSecretStore;
	}): Promise<{
		readonly connectionString: string;
		readonly expiresAtMs?: number;
	}>;
	issueClaimLink?(input: {
		readonly idempotencyKey: string;
		readonly store: OpenedSecretStore;
	}): Promise<JournalClaimLink>;
}

export type JournalClaimLink = Readonly<{ url: string; expiresAtMs: number }>;

export type JournalFleetMember = Readonly<{ id: string; plan: string }>;

export type JournalFleetLayout = Readonly<{
	members: readonly JournalFleetMember[];
	witnesses: readonly JournalFleetMember[];
}>;

function journalMemberKey(id: string): string {
	return `hobo-cd-journal:${id}`;
}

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
		const unchangedSettings = saved[JOURNAL_FLEET_SETTING] !== undefined;
		if (missing.length > 0 || !unchangedSettings)
			await store.port.proveWritable?.([
				...missing.flatMap((member) => [
					journalMemberUrlEntry(member.id),
					journalMemberClaimEntry(member.id),
				]),
				"HOBO_CD_SETTINGS",
			]);
		return {
			saved,
			layout,
			missing,
			roster: `${layout.members.map(entry).join(", ")}; witness ${layout.witnesses.map(entry).join(", ")}`,
			unchangedSettings,
		};
	};
	const initial = await inspect();
	if (initial.missing.length === 0 && initial.unchangedSettings)
		return {
			id: "cd-journal",
			outcome: "unchanged",
			detail: `fleet ${initial.roster}; connection strings in ${store.id}`,
		};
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
		readonly claimBeforeMs: number;
	};
	const outcome = await withPreparedStoreWriteLock<FleetWrite, FleetOutcome>(
		store,
		async () => {
			const state = await inspect();
			if (state.missing.length === 0 && state.unchangedSettings)
				return {
					kind: "completed",
					result: {
						kind: "unchanged",
						state,
						claimBeforeMs: Infinity,
					} as const,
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
			let claimBeforeMs = Infinity;
			try {
				for (const { member, provisioner } of operations) {
					const created = await provisioner.create({
						member: member.id,
						idempotencyKey: journalMemberKey(member.id),
						store,
					});
					if (!/^postgres(ql)?:\/\//u.test(created.connectionString))
						throw new Error(
							`the ${member.plan} database for ${member.id} came back without a PostgreSQL connection string`,
						);
					await store.port.put(
						journalMemberUrlEntry(member.id),
						created.connectionString,
					);
					claimBeforeMs = Math.min(
						claimBeforeMs,
						created.expiresAtMs ?? Infinity,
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
				return { kind: "completed", state, claimBeforeMs } as const;
			} catch (error) {
				if (error instanceof Error && storeOwnershipRefusal(error)) throw error;
				throw new OwnerStoreOperationUncertainError();
			}
		},
	);
	const { missing, roster } = outcome.state;
	if (outcome.kind === "unchanged")
		return {
			id: "cd-journal",
			outcome: "unchanged",
			detail: `fleet ${roster}; connection strings in ${store.id}`,
		};
	const deadline = Number.isFinite(outcome.claimBeforeMs)
		? ` before ${new Date(outcome.claimBeforeMs).toISOString()}`
		: "";
	const claims =
		missing.length > 0
			? ` Claim each new database${deadline} to keep it, because an unclaimed one expires: ${missing.map((member) => `hobo cd journal claim ${member.id}`).join(", ")}.`
			: "";
	return {
		id: "cd-journal",
		outcome: missing.length > 0 ? "created" : "unchanged",
		detail: `fleet ${roster}; connection strings in ${store.id}.${claims}`,
	};
}

export class JournalMemberNotClaimableError extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "JournalMemberNotClaimableError";
	}
}

export type JournalClaimStep = Readonly<{
	member: string;
	linkEntry: string;
	connectionEntry: string;
	expiresAtMs: number;
}>;

type JournalClaimRequest = {
	readonly store: OpenedSecretStore;
	readonly provisioners: readonly JournalMemberProvisioner[];
	readonly member: string;
};

async function issueJournalClaim(input: JournalClaimRequest) {
	const { store } = input;
	const layout = savedLayout(await familySettings(store, "cd").read());
	if (layout === undefined)
		throw new JournalMemberNotClaimableError(
			"There is no journal fleet yet. Run hobo cd up to create it.",
		);
	const fleet = [...layout.members, ...layout.witnesses];
	const member = fleet.find(({ id }) => id === input.member);
	if (member === undefined)
		throw new JournalMemberNotClaimableError(
			`The journal fleet has no member with that name. Its members are ${fleet.map(({ id }) => id).join(", ")}.`,
		);
	const provisioner = input.provisioners.find(
		({ plan }) => plan === member.plan,
	);
	if (provisioner?.issueClaimLink === undefined)
		throw new JournalMemberNotClaimableError(
			`HoBo cannot make a claim link for ${member.plan} databases.`,
		);
	await store.port.proveWritable?.([journalMemberClaimEntry(member.id)]);
	const link = await provisioner.issueClaimLink({
		idempotencyKey: journalMemberKey(member.id),
		store,
	});
	return { member: member.id, link };
}

export async function prepareJournalClaim(
	input: JournalClaimRequest,
): Promise<JournalClaimStep> {
	const result = await withStoreWriteLock(input.store, async () => {
		let issued: Awaited<ReturnType<typeof issueJournalClaim>>;
		try {
			issued = await issueJournalClaim(input);
		} catch (error) {
			return { error };
		}
		const { member, link } = issued;
		const linkEntry = journalMemberClaimEntry(member);
		try {
			await input.store.port.put(linkEntry, link.url);
		} catch (error) {
			if (error instanceof Error && storeOwnershipRefusal(error)) throw error;
			throw new OwnerStoreOperationUncertainError();
		}
		return {
			member,
			linkEntry,
			connectionEntry: journalMemberUrlEntry(member),
			expiresAtMs: link.expiresAtMs,
		};
	});
	if ("error" in result) throw result.error;
	return result;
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
