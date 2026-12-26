import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DedicatedServerTerms } from "@hobo/manifest-recipes";
import type { HttpTransport } from "@hobo-labs/core";
import {
	holdServerFunds,
	markServerFundsUncertain,
	settleUnusedServerFunds,
} from "./dedicated-server-funds.js";
import {
	appendServerEvent,
	readServerRecord,
	type ServerFacts,
	type ServerHold,
	type ServerProject,
	type ServerRecord,
	type ServerSettings,
	type ServerStep,
	type ServerStepKind,
	serverDirectory,
} from "./dedicated-server-journal.js";
import { setupDigestOf, usd } from "./dedicated-server-setup.js";
import {
	acquireLocalStateLock,
	LocalStateLockBusyError,
} from "./local-state-lock.js";

export interface ServerQuote {
	readonly hourlyUsdMicros: number;
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
	readonly available: boolean;
}

export interface ObservedServerPart {
	readonly physicalId: string;
	readonly owned: boolean;
	readonly ready: boolean;
	readonly permanent?: boolean;
	readonly drifted?: boolean;
	readonly facts?: ServerFacts;
}

interface ListedServer {
	readonly id: string;
	readonly name: string;
}

export interface ServerPart {
	read(): Promise<ObservedServerPart | undefined>;
	create(): Promise<ObservedServerPart>;
	remove(): Promise<void>;
	readonly listed?: () => Promise<readonly ListedServer[]>;
}

export interface ServerPlan {
	readonly name: string;
	readonly offerDigest: string;
	readonly terms: DedicatedServerTerms;
	readonly setup?: string;
	readonly physicalIds: ReadonlyMap<ServerStepKind, string>;
}

export interface DedicatedServerProvider {
	readonly providerId: string;
	readonly productId: string;
	readonly accountId: string;
	quote(
		terms: DedicatedServerTerms,
		transport: HttpTransport,
	): Promise<ServerQuote>;
	part(
		kind: ServerStepKind,
		plan: ServerPlan,
		transport: HttpTransport,
	): ServerPart;
}

export interface ServerTiming {
	readonly now: () => number;
	readonly wait: (ms: number) => Promise<void>;
	readonly settleMs: number;
	readonly unansweredMs: number;
	readonly readyMs: number;
	readonly pollMs: number;
}

export const SERVER_TIMING: ServerTiming = {
	now: Date.now,
	wait: sleep,
	settleMs: 120_000,
	unansweredMs: 600_000,
	readyMs: 300_000,
	pollMs: 5_000,
};

export type ServerRefusalCode =
	| "HOBO_UP_OFFER_EXPIRED"
	| "HOBO_SERVER_ACCOUNT_REFUSED"
	| "HOBO_SERVER_BUSY"
	| "HOBO_SERVER_CAPACITY_CHANGED"
	| "HOBO_SERVER_CREATE_REFUSED"
	| "HOBO_SERVER_CREATE_UNCONFIRMED"
	| "HOBO_SERVER_DELETE_UNCONFIRMED"
	| "HOBO_SERVER_DUPLICATE"
	| "HOBO_SERVER_ENDED"
	| "HOBO_SERVER_MISSING"
	| "HOBO_SERVER_NOT_OURS"
	| "HOBO_SERVER_OTHER_ACCOUNT"
	| "HOBO_SERVER_OTHER_OFFER"
	| "HOBO_SERVER_PRICE_CHANGED"
	| "HOBO_SERVER_PROVIDER_UNREACHABLE"
	| "HOBO_SERVER_REMOVAL_UNCONFIRMED"
	| "HOBO_SERVER_SETUP_CHANGED"
	| "HOBO_SERVER_TERM_ENDED"
	| "HOBO_SERVER_TERMS_NOT_MET";

export class ServerRefusal extends Error {
	readonly code: ServerRefusalCode;
	constructor(code: ServerRefusalCode, message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "ServerRefusal";
		this.code = code;
	}
}

export function notOurs(cause?: unknown): ServerRefusal {
	return new ServerRefusal(
		"HOBO_SERVER_NOT_OURS",
		"A resource with this server's name exists in the account, but HoBo did not create it for this offer. HoBo left it alone.",
		cause,
	);
}

const HOUR_MS = 3_600_000;
const CREATE_ORDER = ["network", "firewall", "server"] as const;
const REMOVE_ORDER = ["server", "firewall", "network"] as const;

type Reply = "not-sent" | "refused" | "unknown" | "accepted";

function watchMutations(inner: HttpTransport) {
	let authorize: (() => void) | undefined;
	let beforeSend: (() => Promise<void>) | undefined;
	let reply: Reply = "not-sent";
	let status: number | undefined;
	const transport: HttpTransport = async (request) => {
		if (request.method === "GET") return inner(request);
		if (beforeSend) await beforeSend();
		authorize?.();
		reply = "unknown";
		status = undefined;
		const response = await inner(request);
		status = response.status;
		if (status >= 200 && status < 300) reply = "accepted";
		else if (status >= 400 && status < 500 && status !== 408) reply = "refused";
		return response;
	};
	return {
		transport,
		begin(check: () => void, verify?: () => Promise<void>) {
			beforeSend = verify;
			authorize = check;
			reply = "not-sent";
			status = undefined;
		},
		outcome: () => ({ reply, status }),
	};
}

export function serverNameOf(offerDigest: string): string {
	return `hobo-${offerDigest.slice("sha256:".length, "sha256:".length + 26)}`;
}

function holdFor(
	terms: DedicatedServerTerms,
	quote: ServerQuote,
	offerDigest: string,
	provider: DedicatedServerProvider,
	projectDir: string,
	nowMs: number,
): ServerHold {
	const heldUsdMicros = quote.hourlyUsdMicros * terms.hours;
	if (!Number.isSafeInteger(heldUsdMicros) || heldUsdMicros < 1)
		throw new ServerRefusal(
			"HOBO_SERVER_PRICE_CHANGED",
			"The provider did not return a usable hourly price. HoBo created no server.",
		);
	if (heldUsdMicros > terms.maximumUsdMicros)
		throw new ServerRefusal(
			"HOBO_SERVER_PRICE_CHANGED",
			`The provider now charges ${usd(heldUsdMicros)} for ${terms.hours} hours of ${terms.size}. The accepted offer allows ${usd(terms.maximumUsdMicros)}. HoBo created no server.`,
		);
	if (
		!quote.available ||
		quote.vcpus < terms.minimumVcpus ||
		quote.memoryMb < terms.minimumMemoryMb ||
		quote.diskGb < terms.minimumDiskGb
	)
		throw new ServerRefusal(
			"HOBO_SERVER_CAPACITY_CHANGED",
			`The provider does not offer ${terms.size} in ${terms.region} with the accepted capacity. HoBo created no server.`,
		);
	return {
		projectDir,
		offerDigest,
		name: serverNameOf(offerDigest),
		providerId: provider.providerId,
		productId: provider.productId,
		accountId: provider.accountId,
		terms: { ...terms },
		hourlyUsdMicros: quote.hourlyUsdMicros,
		heldUsdMicros,
		startedAtMs: nowMs,
		endsAtMs: nowMs + terms.hours * HOUR_MS,
	};
}

function requireSameAccount(
	{ hold }: ServerRecord,
	provider: DedicatedServerProvider,
): void {
	if (
		hold.accountId === provider.accountId &&
		hold.providerId === provider.providerId
	)
		return;
	throw new ServerRefusal(
		"HOBO_SERVER_OTHER_ACCOUNT",
		"The access token belongs to a different provider account than this server. Nothing was changed, and the server may still be billed. Save a token for the original account in the project's CD owner store, then run this command again.",
	);
}

async function exclusively<T>(
	project: ServerProject,
	action: () => Promise<T>,
): Promise<T> {
	const directory = serverDirectory(project);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	let release: () => void;
	try {
		release = acquireLocalStateLock(join(directory, "lock.sqlite"));
	} catch (error) {
		if (error instanceof LocalStateLockBusyError)
			throw new ServerRefusal(
				"HOBO_SERVER_BUSY",
				"Another command is changing this server. Wait for it to finish, then run this command again.",
			);
		throw error;
	}
	try {
		return await action();
	} finally {
		release();
	}
}

interface ServerInput {
	readonly requireOffer?: () => void;
	readonly project: ServerProject;
	readonly provider: DedicatedServerProvider;
	readonly transport: HttpTransport;
	readonly timing?: Partial<ServerTiming>;
	readonly progress?: (message: string) => void;
}

function session(input: ServerInput, offerDigest: string) {
	const { project, provider } = input;
	const timing = { ...SERVER_TIMING, ...input.timing };
	const watched = watchMutations(input.transport);
	const partOf = (
		kind: ServerStepKind,
		record: ServerRecord,
		setup?: string,
		pin: { readonly id: string | undefined } = {
			id: record.steps.get(kind)?.physicalId,
		},
	): ServerPart => {
		const physicalIds = new Map<ServerStepKind, string>();
		for (const [step, { physicalId }] of record.steps)
			if (step !== kind && physicalId !== undefined)
				physicalIds.set(step, physicalId);
		if (pin.id !== undefined) physicalIds.set(kind, pin.id);
		return provider.part(
			kind,
			{
				name: record.hold.name,
				offerDigest,
				terms: record.hold.terms,
				...(setup === undefined ? undefined : { setup }),
				physicalIds,
			},
			watched.transport,
		);
	};
	async function current(): Promise<ServerRecord> {
		const record = await readServerRecord(project);
		if (record?.hold.offerDigest !== offerDigest)
			throw new Error("The server record changed while it was in use.");
		return record;
	}
	async function readPart(
		part: ServerPart,
	): Promise<ObservedServerPart | undefined> {
		let observed: ObservedServerPart | undefined;
		try {
			observed = await part.read();
		} catch (error) {
			const listed = await part.listed?.().catch(() => []);
			if (listed && listed.length > 1)
				throw new ServerRefusal(
					"HOBO_SERVER_DUPLICATE",
					`The account has ${listed.length} servers for this offer, and the provider bills each one. Run \`hobo down --delete\` to remove them.`,
					error,
				);
			if (error instanceof ServerRefusal) throw error;
			throw new ServerRefusal(
				"HOBO_SERVER_PROVIDER_UNREACHABLE",
				"The provider did not give a usable answer about this server. The held amount stays held.",
				error,
			);
		}
		if (observed !== undefined && !observed.owned) throw notOurs();
		return observed;
	}
	async function awaitVisible(part: ServerPart, untilMs: number) {
		for (;;) {
			const observed = await readPart(part);
			if (observed !== undefined || timing.now() >= untilMs) return observed;
			await timing.wait(timing.pollMs);
		}
	}
	const undecidedUntil = (kind: ServerStepKind, { state, atMs }: ServerStep) =>
		kind === "server" &&
		(state === "sent" || state === "unconfirmed") &&
		timing.now() < atMs + timing.unansweredMs
			? new Date(atMs + timing.unansweredMs).toISOString()
			: undefined;
	return {
		current,
		partOf,
		readPart,
		awaitVisible,
		undecidedUntil,
		timing,
		watched,
	};
}

async function requireEmptyListing(part: ServerPart): Promise<void> {
	if ((await listedServers(part)).length > 0)
		throw new ServerRefusal(
			"HOBO_SERVER_CREATE_UNCONFIRMED",
			"The provider lists a server tagged for this offer, but HoBo cannot match it by name. Check the account before retrying. The held amount stays held.",
		);
}

const CREATE_ATTEMPTS = 2;

function refuseDrift(kind: ServerStepKind): never {
	throw new ServerRefusal(
		"HOBO_SERVER_TERMS_NOT_MET",
		`The ${kind} in the account does not have the settings HoBo asked for, so HoBo stopped. A server behind it may accept inbound connections the offer does not allow. Run \`hobo down --delete\` to remove everything created for this offer.`,
	);
}

function requireCurrentTerm(hold: ServerHold, nowMs: number): void {
	if (nowMs >= hold.endsAtMs)
		throw new ServerRefusal(
			"HOBO_SERVER_TERM_ENDED",
			`This server's term ended at ${new Date(hold.endsAtMs).toISOString()}. The provider keeps billing it until it is removed. Run \`hobo down --delete\` to remove it.`,
		);
}

async function converge(
	run: ReturnType<typeof session>,
	input: ServerInput,
	kind: ServerStepKind,
	setup: string,
	beforeCreate?: (record: ServerRecord) => Promise<void>,
): Promise<ObservedServerPart> {
	const { project } = input;
	let unanswered = false;
	const done = async (observed: ObservedServerPart) => {
		await appendServerEvent(project, {
			type: "server.PartConfirmed",
			data: { kind, physicalId: observed.physicalId, atMs: run.timing.now() },
		});
		return observed;
	};
	for (let attempt = 1; ; attempt += 1) {
		const record = await run.current();
		const part = run.partOf(kind, record, setup);
		const step = record.steps.get(kind);
		if (step?.state === "confirmed") {
			const observed = await run.readPart(part);
			if (observed?.physicalId === step.physicalId && observed) return observed;
			throw new ServerRefusal(
				"HOBO_SERVER_MISSING",
				`The ${kind} HoBo created for this offer is no longer in the account. HoBo does not create a second one. Run \`hobo down --delete\` to close this server, then accept a new offer.`,
			);
		}
		if (step?.state === "sent" || step?.state === "unconfirmed") {
			unanswered = true;
			markServerFundsUncertain(project, record.hold, run.timing.now());
			input.progress?.(
				`hobo up: checking whether the earlier ${kind} request reached the provider`,
			);
			const observed = await run.awaitVisible(
				part,
				step.atMs + run.timing.settleMs,
			);
			if (observed !== undefined) return done(observed);
			const undecided = run.undecidedUntil(kind, step);
			if (undecided !== undefined)
				throw new ServerRefusal(
					"HOBO_SERVER_CREATE_UNCONFIRMED",
					`The provider did not confirm the ${kind}, so it may still appear. The held amount stays held. HoBo will not ask for another one before ${undecided}. Run \`hobo up\` again after that time.`,
				);
			if (attempt > CREATE_ATTEMPTS)
				throw new ServerRefusal(
					"HOBO_SERVER_CREATE_UNCONFIRMED",
					`The provider did not confirm the ${kind}. The held amount stays held. Run \`hobo up\` again to continue the same server.`,
				);
		}
		await beforeCreate?.(record);
		const authorize = () => {
			requireCurrentTerm(record.hold, run.timing.now());
			input.requireOffer?.();
		};
		authorize();
		await appendServerEvent(project, {
			type: "server.PartSent",
			data: { kind, atMs: run.timing.now() },
		});
		run.watched.begin(
			authorize,
			unanswered && kind === "server"
				? () => requireEmptyListing(part)
				: undefined,
		);
		try {
			const created = await part.create();
			if (!created.owned) throw notOurs();
			return await done(created);
		} catch (error) {
			const { reply, status } = run.watched.outcome();
			if (!unanswered && (reply === "not-sent" || reply === "refused")) {
				await appendServerEvent(project, {
					type: "server.PartRefused",
					data: { kind, atMs: run.timing.now() },
				});
				if (error instanceof ServerRefusal) throw error;
				if (reply === "not-sent")
					throw new ServerRefusal(
						"HOBO_SERVER_PROVIDER_UNREACHABLE",
						`HoBo could not check the account before creating the ${kind}, so it created nothing. Run \`hobo up\` again.`,
						error,
					);
				throw new ServerRefusal(
					"HOBO_SERVER_CREATE_REFUSED",
					`The provider refused to create the ${kind} (HTTP ${status}). The account may have reached its limit. The held amount stays held. Fix the account, then run \`hobo up\` again, or run \`hobo down --delete\` to close this server.`,
					error,
				);
			}
			const unsentRetry = unanswered && reply === "not-sent";
			await appendServerEvent(project, {
				type: "server.PartUnconfirmed",
				data: {
					kind,
					atMs: unsentRetry && step ? step.atMs : run.timing.now(),
				},
			});
			markServerFundsUncertain(project, record.hold, run.timing.now());
			if (unsentRetry && error instanceof ServerRefusal) throw error;
			if (
				attempt >= CREATE_ATTEMPTS ||
				reply === "refused" ||
				reply === "not-sent"
			)
				throw new ServerRefusal(
					"HOBO_SERVER_CREATE_UNCONFIRMED",
					`The provider did not confirm the ${kind}. The held amount stays held. Run \`hobo up\` again to continue the same server.`,
					error,
				);
		}
	}
}

function refuseMismatch(record: ServerRecord, server: ObservedServerPart) {
	const { terms } = record.hold;
	const { facts } = server;
	if (
		facts === undefined ||
		facts.region !== terms.region ||
		facts.size !== terms.size ||
		facts.vcpus < terms.minimumVcpus ||
		facts.memoryMb < terms.minimumMemoryMb ||
		facts.diskGb < terms.minimumDiskGb
	)
		throw new ServerRefusal(
			"HOBO_SERVER_TERMS_NOT_MET",
			"The server the provider created does not match the accepted region or capacity. It exists and is billed. Run `hobo down --delete` to remove it.",
		);
}

export interface ProvisionedServer {
	readonly record: ServerRecord;
	readonly ready: boolean;
}

export async function provisionDedicatedServer(
	input: ServerInput & {
		readonly offerDigest: string;
		readonly terms: DedicatedServerTerms;
		readonly setup: string;
		readonly prepareAccess?: () => Promise<ServerSettings>;
	},
): Promise<ProvisionedServer> {
	const { project, provider, offerDigest, terms, setup } = input;
	if (setupDigestOf(setup) !== terms.setupDigest)
		throw new ServerRefusal(
			"HOBO_SERVER_SETUP_CHANGED",
			"The server setup changed after the offer was accepted. Nothing was created. Review and accept a new offer.",
		);
	return exclusively(project, async () => {
		const run = session(input, offerDigest);
		const existing = await readServerRecord(project);
		if (existing?.closed && existing.hold.offerDigest === offerDigest)
			throw new ServerRefusal(
				"HOBO_SERVER_ENDED",
				"This offer's server was already closed. Accept a new offer to create another one.",
			);
		if (
			existing &&
			!existing.closed &&
			existing.hold.offerDigest !== offerDigest
		)
			throw new ServerRefusal(
				"HOBO_SERVER_OTHER_OFFER",
				"This project already has a server from an earlier offer. Run `hobo down --delete` to remove it first.",
			);
		if (existing?.closed === false && existing.removing)
			throw new ServerRefusal(
				"HOBO_SERVER_ENDED",
				"This server is being removed. Run `hobo down --delete` to finish.",
			);
		const priced = async () => {
			let quote: ServerQuote;
			try {
				quote = await provider.quote(terms, input.transport);
			} catch (error) {
				if (error instanceof ServerRefusal) throw error;
				throw new ServerRefusal(
					"HOBO_SERVER_PROVIDER_UNREACHABLE",
					"HoBo could not read the account and the current price, so it sent no request for a server.",
					error,
				);
			}
			return holdFor(
				terms,
				quote,
				offerDigest,
				provider,
				project.projectDir,
				run.timing.now(),
			);
		};
		const resumed = existing?.closed === false;
		const keepAccess = async (settings: ServerSettings | undefined) => {
			if (settings !== undefined)
				await appendServerEvent(project, {
					type: "server.AccessPrepared",
					data: { atMs: run.timing.now(), settings },
				});
		};
		if (!resumed) {
			const data = await priced();
			input.requireOffer?.();
			const settings = await input.prepareAccess?.();
			input.requireOffer?.();
			await appendServerEvent(project, { type: "server.Held", data });
			await keepAccess(settings);
		}
		const opened = await run.current();
		requireSameAccount(opened, provider);
		const { hold } = opened;
		const nowMs = run.timing.now();
		requireCurrentTerm(hold, nowMs);
		input.requireOffer?.();
		holdServerFunds(project, hold, nowMs);
		for (const kind of CREATE_ORDER.slice(0, -1)) {
			input.progress?.(`hobo up: preparing the ${kind}`);
			if ((await converge(run, input, kind, setup)).drifted) refuseDrift(kind);
		}
		input.progress?.("hobo up: preparing the server");
		const created = await converge(
			run,
			input,
			"server",
			setup,
			async (record) => {
				if (!resumed) return;
				const { heldUsdMicros } = await priced();
				if (heldUsdMicros > record.hold.heldUsdMicros)
					throw new ServerRefusal(
						"HOBO_SERVER_PRICE_CHANGED",
						`The provider now charges ${usd(heldUsdMicros)} for this server, more than the ${usd(record.hold.heldUsdMicros)} held for it. HoBo sent no new request. Run \`hobo down --delete\`, then accept a new offer.`,
					);
				if (record.settings === undefined)
					await keepAccess(await input.prepareAccess?.());
			},
		);
		if ((await run.current()).settings === undefined)
			await keepAccess(await input.prepareAccess?.().catch(() => undefined));
		let server: ObservedServerPart | undefined = created;
		const part = run.partOf("server", await run.current(), setup, {
			id: undefined,
		});
		const firewall = run.partOf("firewall", await run.current(), setup);
		const untilMs = run.timing.now() + run.timing.readyMs;
		let ready = false;
		for (;;) {
			try {
				server = await run.readPart(part);
				if (server && server.physicalId !== created.physicalId)
					throw new ServerRefusal(
						"HOBO_SERVER_NOT_OURS",
						"The provider now lists a different server under this server's name. Run `hobo down --delete` to remove what HoBo created.",
					);
				const guard = await run.readPart(firewall);
				if (guard?.drifted) refuseDrift("firewall");
				ready = server?.ready === true && guard?.ready === true;
			} catch (error) {
				if (
					!(error instanceof ServerRefusal) ||
					error.code !== "HOBO_SERVER_PROVIDER_UNREACHABLE"
				)
					throw error;
			}
			if (ready || run.timing.now() >= untilMs) break;
			await run.timing.wait(run.timing.pollMs);
		}
		const record = await run.current();
		if (server === undefined)
			throw new ServerRefusal(
				"HOBO_SERVER_MISSING",
				"The provider accepted the server but does not list it. It may still be billed. Run `hobo down --delete` to close it, and check the account.",
			);
		refuseMismatch(record, server);
		if (server.drifted) refuseDrift("server");
		return { record, ready };
	});
}

export interface RemovedServer {
	readonly record: ServerRecord;
	readonly created: boolean;
	readonly released: boolean;
}

export interface ServerDeletion {
	readonly record: ServerRecord;
	readonly servers: number;
}

export async function removeDedicatedServer(
	input: ServerInput & {
		readonly confirm: (deletion: ServerDeletion) => Promise<void>;
	},
): Promise<RemovedServer | undefined> {
	const { project } = input;
	if (!existsSync(serverDirectory(project))) return undefined;
	return exclusively(project, async () => {
		const existing = await readServerRecord(project);
		if (existing === undefined || existing.closed) return undefined;
		requireSameAccount(existing, input.provider);
		const run = session(input, existing.hold.offerDigest);
		const servers = await serversToDelete(run, existing);
		if (servers !== undefined)
			await input.confirm({ record: existing, servers: servers.size });
		if (!existing.removing)
			await appendServerEvent(project, {
				type: "server.RemovalStarted",
				data: { atMs: run.timing.now() },
			});
		for (const kind of REMOVE_ORDER)
			await removePart(run, input, kind, servers);
		const record = await run.current();
		const created = record.steps.get("server")?.everExisted === true;
		const released =
			!created &&
			settleUnusedServerFunds(project, record.hold, run.timing.now());
		await appendServerEvent(project, {
			type: "server.Closed",
			data: { atMs: run.timing.now() },
		});
		return { record: await run.current(), created, released };
	});
}

async function serversToDelete(
	run: ReturnType<typeof session>,
	record: ServerRecord,
): Promise<ReadonlySet<string> | undefined> {
	const step = record.steps.get("server");
	if (step === undefined || step.state === "removed" || step.state === "kept")
		return undefined;
	const named = run.partOf("server", record, undefined, { id: undefined });
	const found = new Set(await deletionIds(named, record));
	if (step.physicalId !== undefined || found.size === 0) {
		const part =
			step.physicalId === undefined ? named : run.partOf("server", record);
		try {
			const observed = await run.readPart(part);
			if (observed) found.add(observed.physicalId);
		} catch (error) {
			if (
				step.state !== "refused" ||
				!(error instanceof ServerRefusal) ||
				error.code !== "HOBO_SERVER_NOT_OURS"
			)
				throw error;
		}
	}
	return step.state === "refused" && found.size === 0 ? undefined : found;
}

async function deletionIds(
	named: ServerPart,
	record: ServerRecord,
): Promise<readonly string[]> {
	const listed = await listedServers(named);
	const pinned = record.steps.get("server")?.physicalId;
	if (listed.some(({ id, name }) => id !== pinned && name !== record.hold.name))
		throw new ServerRefusal(
			"HOBO_SERVER_DELETE_UNCONFIRMED",
			"A server tagged for this offer has a different name and no matching recorded ID. Check the account before removing it. HoBo keeps the firewall in place.",
		);
	return listed.map(({ id }) => id);
}

async function listedServers(
	named: ServerPart,
): Promise<readonly ListedServer[]> {
	try {
		return (await named.listed?.()) ?? [];
	} catch (error) {
		throw new ServerRefusal(
			"HOBO_SERVER_PROVIDER_UNREACHABLE",
			"The provider did not give a usable answer about this server. The held amount stays held.",
			error,
		);
	}
}

async function removePart(
	run: ReturnType<typeof session>,
	input: ServerInput,
	kind: ServerStepKind,
	servers: ReadonlySet<string> | undefined,
): Promise<void> {
	const { project } = input;
	const record = await run.current();
	const step = record.steps.get(kind);
	if (step === undefined || step.state === "removed" || step.state === "kept")
		return;
	const named = run.partOf(kind, record, undefined, { id: undefined });
	let part = step.physicalId === undefined ? named : run.partOf(kind, record);
	const confirmed = (id: string) => {
		if (kind === "server" && !servers?.has(id))
			throw new ServerRefusal(
				"HOBO_SERVER_DELETE_UNCONFIRMED",
				"The provider now lists a different server for this offer. Run `hobo down --delete` again to review the current servers.",
			);
		return run.partOf(kind, record, undefined, { id });
	};
	const unanswered = step.state === "sent" || step.state === "unconfirmed";
	if (unanswered)
		markServerFundsUncertain(project, record.hold, run.timing.now());
	const absent = async () => {
		if (kind === "server" && (await deletionIds(named, record)).length > 0)
			throw new ServerRefusal(
				"HOBO_SERVER_REMOVAL_UNCONFIRMED",
				"The provider still lists a server tagged for this offer. HoBo keeps the firewall in place until the server is gone.",
			);
		await appendServerEvent(project, {
			type: "server.PartRemoved",
			data: { kind, atMs: run.timing.now() },
		});
	};
	await removeExtras(run, input, kind, named, record, confirmed);
	let observed: ObservedServerPart | undefined;
	try {
		observed = await run.awaitVisible(
			part,
			unanswered ? step.atMs + run.timing.settleMs : 0,
		);
	} catch (error) {
		if (
			step.state === "refused" &&
			error instanceof ServerRefusal &&
			error.code === "HOBO_SERVER_NOT_OURS"
		)
			return absent();
		throw error;
	}
	if (observed === undefined && part !== named) {
		part = named;
		observed = await run.readPart(named);
	}
	if (observed === undefined) {
		const undecided = run.undecidedUntil(kind, step);
		if (undecided !== undefined)
			throw new ServerRefusal(
				"HOBO_SERVER_REMOVAL_UNCONFIRMED",
				`The provider lists no ${kind}, but it never answered the request to create one, so it may still appear and be billed. HoBo keeps the firewall in place. Run \`hobo down --delete\` again after ${undecided}.`,
			);
		return absent();
	}
	if (observed.permanent) {
		await appendServerEvent(project, {
			type: "server.PartKept",
			data: { kind, atMs: run.timing.now() },
		});
		return;
	}
	if (kind === "server") part = confirmed(observed.physicalId);
	if (step.physicalId !== observed.physicalId)
		await appendServerEvent(project, {
			type: "server.PartConfirmed",
			data: { kind, physicalId: observed.physicalId, atMs: run.timing.now() },
		});
	input.progress?.(`hobo down: removing the ${kind}`);
	await deleteUntilGone(run, kind, part);
	await removeExtras(run, input, kind, named, record, confirmed);
	if (part !== named) {
		const remaining = await run.readPart(named);
		if (remaining)
			await deleteUntilGone(run, kind, confirmed(remaining.physicalId));
	}
	return absent();
}

async function removeExtras(
	run: ReturnType<typeof session>,
	input: ServerInput,
	kind: ServerStepKind,
	named: ServerPart,
	record: ServerRecord,
	confirmed: (id: string) => ServerPart,
): Promise<void> {
	const listed = await deletionIds(named, record);
	if (listed.length < 2) return;
	input.progress?.(
		`hobo down: removing ${listed.length} copies of the ${kind}`,
	);
	const kept = record.steps.get(kind)?.physicalId ?? listed[0];
	const extras = listed.filter((id) => id !== kept).map(confirmed);
	for (const part of extras) await deleteUntilGone(run, kind, part);
}

async function deleteUntilGone(
	run: ReturnType<typeof session>,
	kind: ServerStepKind,
	part: ServerPart,
): Promise<void> {
	const untilMs = run.timing.now() + run.timing.readyMs;
	let failure: unknown;
	for (;;) {
		try {
			if ((await run.readPart(part)) === undefined) return;
			await part.remove();
			if ((await run.readPart(part)) === undefined) return;
		} catch (error) {
			failure = error;
		}
		if (run.timing.now() >= untilMs)
			throw new ServerRefusal(
				"HOBO_SERVER_REMOVAL_UNCONFIRMED",
				`The provider did not confirm that the ${kind} is gone. It may still be billed. Run \`hobo down --delete\` again.`,
				failure,
			);
		await run.timing.wait(run.timing.pollMs);
	}
}

export async function openServerRecord(
	project: ServerProject,
): Promise<ServerRecord | undefined> {
	const record = await readServerRecord(project);
	return record?.closed === false ? record : undefined;
}
