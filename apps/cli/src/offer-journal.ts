import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_TENANT } from "@hobo/commands";
import { collectStream } from "@hobo/control-plane";
import {
	type DurableEventStore,
	type EventEnvelope,
	OptimisticSequenceConflictError,
} from "@hobo/core";
import { quoteShellString } from "@hobo/core/source-literals";
import {
	type DeploymentOffer,
	type DeploymentOfferAcceptance,
	type DeploymentOfferDecline,
	offerDigest,
} from "@hobo/manifest-recipes";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";

const ACCEPTED = "offer.Accepted";
const DECLINED = "offer.Declined";
const WITHDRAWN = "offer.Withdrawn";
const DEPLOYMENT_REQUESTED = "offer.DeploymentRequested";
const DEPLOYMENT_REFUSED = "offer.DeploymentRefused";
const DEPLOYMENT_SETTLED = "offer.DeploymentSettled";

export type OfferDecision =
	| {
			readonly kind: "accepted";
			readonly offer: DeploymentOffer;
			readonly acceptance: DeploymentOfferAcceptance;
	  }
	| {
			readonly kind: "declined" | "withdrawn";
			readonly offer: DeploymentOffer;
			readonly decline: DeploymentOfferDecline;
	  };

const DECISION_EVENTS = {
	accepted: ACCEPTED,
	declined: DECLINED,
	withdrawn: WITHDRAWN,
} as const satisfies Record<OfferDecision["kind"], string>;

export interface OfferDeployment {
	readonly offerDigest: string;
	readonly target: string;
	readonly outcome: "requested" | "confirmed" | "terms-not-confirmed";
	readonly deploymentId?: string;
}

export interface OfferJournal {
	readonly seq: number;
	readonly decision?: OfferDecision;
	readonly deployments: ReadonlyMap<string, OfferAttempts>;
	readonly heldDigest?: string;
}

interface OfferAttempts {
	readonly deployment: OfferDeployment;
	readonly open: number;
}

export interface OfferProject {
	readonly home: string;
	readonly projectDir: string;
	readonly ownerAbsent?: boolean;
}

export function projectFlags({
	projectDir,
	home,
	ownerAbsent,
}: OfferProject): string {
	return ownerAbsent === true
		? ""
		: ` --cwd ${quoteShellString(resolve(projectDir))} --home ${quoteShellString(resolve(home))}`;
}

const systemClock = { now: () => new Date().toISOString() };

function offerStoreDirectory(home: string): string {
	return join(home, "offers");
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

export function projectStreamKey(projectDir: string): string {
	return createHash("sha256").update(canonicalPath(projectDir)).digest("hex");
}

export function offerStreamFor(projectDir: string): string {
	return `offer:${projectStreamKey(projectDir)}`;
}

async function withOfferStore<T>(
	home: string,
	use: (store: DurableEventStore) => Promise<T>,
): Promise<T> {
	const store = createRuntimeLocalEventStore({
		dataDir: offerStoreDirectory(home),
		clock: systemClock,
	});
	try {
		return await use(store);
	} finally {
		store.close();
	}
}

export async function readOfferEvents(
	project: OfferProject,
): Promise<readonly EventEnvelope[]> {
	if (!existsSync(defaultDbPath(offerStoreDirectory(project.home)))) return [];
	return withOfferStore(project.home, (store) =>
		collectStream(store, offerStreamFor(project.projectDir)),
	);
}

const EMPTY_JOURNAL: OfferJournal = { seq: 0, deployments: new Map() };

function withDeployment(
	journal: OfferJournal,
	digest: string,
	attempts: OfferAttempts | undefined,
): OfferJournal {
	const deployments = new Map(journal.deployments);
	if (attempts === undefined) deployments.delete(digest);
	else deployments.set(digest, attempts);
	return { ...journal, deployments };
}

function otherDeployment(
	recorded: OfferDeployment | undefined,
	{ deploymentId }: OfferDeployment,
): string | undefined {
	return recorded?.deploymentId === deploymentId
		? undefined
		: recorded?.deploymentId;
}

function applyDeployment(
	journal: OfferJournal,
	type: string,
	deployment: OfferDeployment,
): OfferJournal {
	const digest = deployment.offerDigest;
	const current = journal.deployments.get(digest);
	if (type === DEPLOYMENT_SETTLED)
		return withDeployment(journal, digest, {
			deployment:
				otherDeployment(current?.deployment, deployment) === undefined
					? deployment
					: { ...deployment, outcome: "terms-not-confirmed" },
			open: current?.open ?? 0,
		});
	if (type === DEPLOYMENT_REQUESTED)
		return {
			...withDeployment(journal, digest, {
				deployment: current?.deployment ?? deployment,
				open: (current?.open ?? 0) + 1,
			}),
			heldDigest: digest,
		};
	if (current === undefined) return journal;
	const open = current.open - 1;
	return withDeployment(
		journal,
		digest,
		open <= 0 && current.deployment.outcome === "requested"
			? undefined
			: { ...current, open },
	);
}

function applyDecision(
	journal: OfferJournal,
	decision: OfferDecision,
): OfferJournal {
	const { heldDigest, ...rest } = journal;
	switch (decision.kind) {
		case "accepted":
			return {
				...rest,
				decision,
				heldDigest: decision.acceptance.offerDigest,
			};
		case "withdrawn":
			return { ...rest, decision };
		case "declined":
			return {
				...rest,
				decision,
				...(heldDigest === undefined ? undefined : { heldDigest }),
			};
	}
}

export async function readOfferJournal(
	project: OfferProject,
): Promise<OfferJournal> {
	let journal = EMPTY_JOURNAL;
	for (const event of await readOfferEvents(project)) {
		switch (event.type) {
			case ACCEPTED:
			case DECLINED:
			case WITHDRAWN:
				journal = applyDecision(journal, event.data as OfferDecision);
				break;
			case DEPLOYMENT_REQUESTED:
			case DEPLOYMENT_SETTLED:
			case DEPLOYMENT_REFUSED:
				journal = applyDeployment(
					journal,
					event.type,
					event.data as OfferDeployment,
				);
				break;
		}
		journal = { ...journal, seq: event.seq };
	}
	return journal;
}

export function deploymentOf(
	journal: OfferJournal,
	digest: string,
): OfferDeployment | undefined {
	return journal.deployments.get(digest)?.deployment;
}

async function append(
	project: OfferProject,
	expectedSeq: number,
	type: string,
	data: OfferDecision | OfferDeployment,
): Promise<void> {
	await withOfferStore(project.home, (store) =>
		store.append(offerStreamFor(project.projectDir), [{ type, data }], {
			expectedSeq,
			actor: { kind: "service", id: "hobo.offer-journal" },
			tenant: DEFAULT_TENANT,
		}),
	);
}

export async function recordOfferDecision(
	project: OfferProject,
	journal: OfferJournal,
	decision: OfferDecision,
): Promise<void> {
	await append(project, journal.seq, DECISION_EVENTS[decision.kind], decision);
}

export function unconfirmedDeployment(
	journal: OfferJournal,
): OfferDeployment | undefined {
	const deployment =
		journal.heldDigest === undefined
			? undefined
			: deploymentOf(journal, journal.heldDigest);
	return deployment?.outcome === "requested" &&
		deployment.deploymentId === undefined
		? deployment
		: undefined;
}

const APPEND_ATTEMPTS = 20;

async function appendCurrent(
	project: OfferProject,
	type: string,
	deployment: OfferDeployment,
	allows: (journal: OfferJournal) => boolean = () => true,
): Promise<OfferJournal> {
	for (let attempt = 1; ; attempt += 1) {
		const journal = await readOfferJournal(project);
		if (!allows(journal))
			throw new Error(
				"The offer decision or its target changed during this command. Run it again.",
			);
		try {
			await append(project, journal.seq, type, deployment);
			return journal;
		} catch (error) {
			if (
				attempt === APPEND_ATTEMPTS ||
				!(error instanceof OptimisticSequenceConflictError)
			)
				throw error;
		}
	}
}

export async function recordDeploymentRequested(
	project: OfferProject,
	deployment: OfferDeployment,
): Promise<OfferDeployment | undefined> {
	const { offerDigest, target } = deployment;
	const before = await appendCurrent(
		project,
		DEPLOYMENT_REQUESTED,
		deployment,
		(journal) => {
			const earlier = deploymentOf(journal, offerDigest);
			return (
				journal.decision?.kind === "accepted" &&
				journal.decision.acceptance.offerDigest === offerDigest &&
				(earlier === undefined || earlier.target === target)
			);
		},
	);
	return deploymentOf(before, offerDigest);
}

export async function recordDeploymentRefused(
	project: OfferProject,
	deployment: OfferDeployment,
): Promise<void> {
	await appendCurrent(project, DEPLOYMENT_REFUSED, deployment);
}

export async function recordDeploymentSettled(
	project: OfferProject,
	deployment: Required<OfferDeployment>,
): Promise<string | undefined> {
	const current = deploymentOf(
		await readOfferJournal(project),
		deployment.offerDigest,
	);
	if (
		current?.deploymentId === deployment.deploymentId &&
		current.outcome === deployment.outcome
	)
		return undefined;
	const before = await appendCurrent(project, DEPLOYMENT_SETTLED, deployment);
	return otherDeployment(
		deploymentOf(before, deployment.offerDigest),
		deployment,
	);
}

export function decisionSummary(decision: OfferDecision) {
	return {
		decision: decision.kind,
		recipeId: decision.offer.recipeId,
		offerId: decision.offer.offerId,
		offerDigest: offerDigest(decision.offer),
		decisionDigest:
			decision.kind === "accepted"
				? decision.acceptance.acceptanceDigest
				: decision.decline.declineDigest,
		subjectRef:
			decision.kind === "accepted"
				? decision.acceptance.subjectRef
				: decision.decline.subjectRef,
	};
}
