import type { CommandResult, YardRuntime } from "@hobo/commands";
import type { OfferConsent } from "@hobo/economics-broker";
import {
	type DedicatedServerTerms,
	type DeploymentOffer,
	type OfferOwner,
	verifyAcceptance,
} from "@hobo/manifest-recipes";
import {
	OfferOwnerError,
	recordedOfferOwner,
	withdrawalHolds,
} from "./offer-authority.js";
import {
	decisionSummary,
	deploymentOf,
	type OfferDecision,
	type OfferDeployment,
	type OfferJournal,
	type OfferProject,
	projectFlags,
	readOfferJournal,
	recordDeploymentRefused,
	recordDeploymentRequested,
	recordDeploymentSettled,
} from "./offer-journal.js";
import { loadOfferProposal } from "./offer-proposal.js";
import { definitionsOf } from "./recipe-plane.js";

export interface PlacedResource {
	readonly capability: string;
	readonly providerId: string;
	readonly productId: string | undefined;
}

export type ExistingDeployment = "no" | "yes" | "possible";

export interface OfferAttempt {
	refused(): Promise<void>;
	existing(deploymentId: string): ExistingDeployment;
}

export interface OfferedServer {
	readonly expiresAtMs: number;
	readonly offerDigest: string;
	readonly providerId: string;
	readonly target: string;
	readonly terms: DedicatedServerTerms;
}

export interface AuthorizedOffer {
	readonly server: OfferedServer | undefined;
	readonly consent: OfferConsent;
	readonly providerIds: readonly string[];
	readonly camp: string | undefined;
	readonly withdrawCommand: string;
	refusePlacement(placed: readonly PlacedResource[]): CommandResult | undefined;
	refuseTrial(
		target: string,
		cleanupProviders: readonly string[] | undefined,
	): CommandResult | undefined;
	refuseRequest(input: {
		readonly target: string;
		readonly revision: boolean;
		readonly camp: string | null | undefined;
	}): CommandResult | undefined;
	requested(target: string, deploymentId?: string): Promise<OfferAttempt>;
	settled(
		target: string,
		deploymentId: string,
		outcome: "confirmed" | "terms-not-confirmed",
	): Promise<string | undefined>;
}

export type OfferGate =
	| { readonly kind: "none" }
	| { readonly kind: "refused"; readonly refusal: CommandResult }
	| { readonly kind: "authorized"; readonly offer: AuthorizedOffer };

function refuseUp(
	code: string,
	message: string,
	offer: DeploymentOffer,
	project: OfferProject,
	data: NonNullable<CommandResult["data"]>,
): CommandResult {
	return {
		ok: false,
		status: "offer_review_required",
		code,
		message: `hobo up: ${message} Nothing was deployed.`,
		remediation: [
			`Run \`hobo offer ${offer.recipeId}${projectFlags(project)}\` to review and accept current terms.`,
			`Run \`hobo offer withdraw${projectFlags(project)}\` to deploy this project without an offer.`,
		],
		data: { command: "up", ...data },
	};
}

const OWNER_HOSTED = "self-hosted-hobo";

type ProductNames = (providerId: string, name: string) => string | undefined;

function productNames(runtime: YardRuntime): ProductNames {
	const definitions = definitionsOf(runtime);
	return (providerId, name) => {
		const matches = definitions.filter(
			(definition) =>
				definition.providerId === providerId &&
				(definition.id === name || definition.semantics?.productId === name),
		);
		return matches.length === 1 ? matches[0]?.id : undefined;
	};
}

function placementRefusal(
	offer: DeploymentOffer,
	project: OfferProject,
	summary: ReturnType<typeof decisionSummary>,
	placed: readonly PlacedResource[],
	definitionOf: ProductNames,
): CommandResult | undefined {
	const accepted = offer.placements.map((placement) => ({
		capability: placement.capabilityRef,
		providerId: placement.providerId,
		productId: placement.productDefinitionId,
	}));
	const same =
		placed.length === accepted.length &&
		accepted.every(({ capability, providerId, productId }) => {
			const resource = placed.find(
				(candidate) => candidate.capability === capability,
			);
			return (
				resource?.providerId === providerId &&
				resource.productId !== undefined &&
				(resource.productId === productId ||
					definitionOf(providerId, resource.productId) === productId)
			);
		});
	if (same) return undefined;
	return refuseUp(
		"HOBO_UP_OFFER_PLACEMENT_CHANGED",
		`the planned providers or products cannot be matched to accepted offer ${summary.offerDigest}.`,
		offer,
		project,
		{ offer: summary, accepted, placed },
	);
}

function compilationReasons(refusal: CommandResult | undefined) {
	const details =
		refusal?.code === "HOBO_OFFER_REJECTED"
			? (refusal.remediation ?? [])
			: [refusal?.message ?? "the offer no longer compiles"];
	return details.map((detail) => ({ code: "OFFER_NOT_COMPILABLE", detail }));
}

function authorized(
	project: OfferProject,
	journal: OfferJournal,
	decision: Extract<OfferDecision, { kind: "accepted" }>,
	runtime: YardRuntime,
): AuthorizedOffer {
	const { offer, acceptance } = decision;
	const summary = decisionSummary(decision);
	const { offerDigest } = acceptance;
	const earlier = deploymentOf(journal, offerDigest);
	const camps = new Set(offer.placements.map((placement) => placement.campId));
	const trialYards = new Set(
		offer.guestLeases
			.filter((lease) => lease.bootstrapClass !== OWNER_HOSTED)
			.map((lease) => lease.yardId),
	);
	const trialProviders = [
		...new Set(
			offer.placements
				.filter((placement) => trialYards.has(placement.yardId))
				.map((placement) => placement.providerId),
		),
	].sort();
	const rented = offer.placements.find(({ server }) => server);
	return {
		server: rented?.server && {
			expiresAtMs: offer.expiresAtMs,
			offerDigest,
			providerId: rented.providerId,
			target: `server:${rented.providerId}`,
			terms: rented.server,
		},
		consent: {
			offerDigest,
			topologyDigest: acceptance.topologyDigest,
			resolutionDigest: acceptance.resolutionDigest,
			catalogDigest: acceptance.catalogDigest,
			acceptanceDigest: acceptance.acceptanceDigest,
		},
		providerIds: [
			...new Set(offer.placements.map((placement) => placement.providerId)),
		].sort(),
		camp: camps.size === 1 ? [...camps][0] : undefined,
		withdrawCommand: `hobo offer withdraw${projectFlags(project)}`,
		refuseTrial: (target, cleanupProviders) => {
			if (earlier?.target === target) return undefined;
			const unremovable = trialProviders.filter(
				(id) => !cleanupProviders?.includes(id),
			);
			if (unremovable.length === 0) return undefined;
			const why = cleanupProviders
				? `${target} does not say that it can check and delete`
				: "HoBo records no trial for this kind of deployment, so it could not find and delete";
			return refuseUp(
				"HOBO_UP_OFFER_TRIAL_NOT_REMOVABLE",
				`offer ${offerDigest} is a trial. ${why} what an unclaimed trial leaves on ${unremovable.join(", ")}, and that could keep costing money.`,
				offer,
				project,
				{ offer: summary, providers: unremovable },
			);
		},
		refuseRequest: ({ target, revision, camp }) => {
			if (revision)
				return refuseUp(
					"HOBO_UP_OFFER_REVISION_UNSUPPORTED",
					`accepted offer ${offerDigest} covers the current Bindle, not an earlier revision.`,
					offer,
					project,
					{ offer: summary },
				);
			if (camp && (camps.size !== 1 || !camps.has(camp)))
				return refuseUp(
					"HOBO_UP_OFFER_PLACEMENT_CHANGED",
					`accepted offer ${offerDigest} does not place every resource in Camp ${camp}.`,
					offer,
					project,
					{ offer: summary, camp },
				);
			if (earlier?.outcome === "terms-not-confirmed")
				return refuseUp(
					"HOBO_UP_OFFER_NOT_HONOURED",
					`${earlier.target} already created ${earlier.deploymentId} for offer ${offerDigest} without confirming its terms, so repeating it could create another deployment.`,
					offer,
					project,
					{ offer: summary, deployment: earlier },
				);
			if (earlier !== undefined && earlier.target !== target)
				return refuseUp(
					"HOBO_UP_OFFER_TARGET_CHANGED",
					`offer ${offerDigest} was already used on ${earlier.target}, so deploying it to ${target} could create a second deployment.`,
					offer,
					project,
					{ offer: summary, deployment: earlier, target },
				);
			return undefined;
		},
		refusePlacement: (placed) =>
			placementRefusal(offer, project, summary, placed, productNames(runtime)),
		requested: async (target, deploymentId) => {
			const deployment: OfferDeployment = {
				offerDigest,
				target,
				outcome: "requested",
				...(deploymentId === undefined ? undefined : { deploymentId }),
			};
			const before = await recordDeploymentRequested(project, deployment);
			return {
				refused: () => recordDeploymentRefused(project, deployment),
				existing: (placedId) => {
					if (before === undefined) return "no";
					if (before.deploymentId === undefined) return "possible";
					return before.deploymentId === placedId ? "yes" : "no";
				},
			};
		},
		settled: (target, deploymentId, outcome) =>
			recordDeploymentSettled(project, {
				offerDigest,
				target,
				deploymentId,
				outcome,
			}),
	};
}

export async function authorizeAcceptedOffer(
	input: OfferProject & {
		readonly runtime: YardRuntime | undefined;
		readonly nowMs: number;
	},
): Promise<OfferGate> {
	const { runtime, nowMs, ...project } = input;
	const { projectDir, home } = project;
	const journal = await readOfferJournal(project);
	const { decision } = journal;
	if (decision === undefined) return { kind: "none" };
	const { offer } = decision;
	const summary = decisionSummary(decision);
	const refuse = (
		code: string,
		message: string,
		reasons: readonly Readonly<{ code: string; detail: string }>[] = [],
	): OfferGate => ({
		kind: "refused",
		refusal: refuseUp(code, message, offer, project, {
			offer: summary,
			reasons,
		}),
	});
	let owner: OfferOwner;
	try {
		owner = recordedOfferOwner(home);
	} catch (error) {
		if (error instanceof OfferOwnerError)
			return refuse(error.code, error.message);
		throw error;
	}
	if (decision.kind !== "accepted") {
		if (
			decision.kind === "withdrawn" &&
			withdrawalHolds(decision, owner, nowMs)
		)
			return { kind: "none" };
		return refuse(
			"HOBO_UP_OFFER_DECLINED",
			`offer ${summary.offerDigest} was ${decision.kind}.`,
		);
	}
	if (runtime === undefined)
		return refuse(
			"HOBO_UP_OFFER_UNVERIFIABLE",
			`this session cannot check accepted offer ${summary.offerDigest}.`,
		);
	const proposal = await loadOfferProposal({
		runtime,
		recipeId: offer.recipeId,
		projectDir,
		home,
		evidenceAtMs: offer.issuedAtMs,
	});
	const replay = {
		algorithm: offer.signature.algorithm,
		keyId: offer.signature.keyId,
		sign: () => offer.signature.signature,
	};
	const [accepted, current] = proposal.ok
		? [
				proposal.compile(offer.issuedAtMs, replay),
				proposal.compile(nowMs, replay),
			]
		: [proposal, proposal];
	if (!proposal.ok || !accepted.ok || !current.ok) {
		const refusal = accepted.ok
			? !current.ok && current.refusal
			: accepted.refusal;
		return refuse(
			"HOBO_UP_OFFER_CHANGED",
			`accepted offer ${summary.offerDigest} no longer compiles.`,
			compilationReasons(refusal || undefined),
		);
	}
	const verdict = verifyAcceptance({
		acceptance: decision.acceptance,
		offer: accepted.offer,
		catalogDigest: proposal.catalogDigest,
		nowMs,
		issuer: owner,
		owner,
	});
	if (!verdict.valid) {
		const expired = verdict.reasons.every(
			(reason) => reason.code === "OFFER_EXPIRED",
		);
		return refuse(
			expired ? "HOBO_UP_OFFER_EXPIRED" : "HOBO_UP_OFFER_CHANGED",
			expired
				? `accepted offer ${summary.offerDigest} has expired.`
				: `the terms changed since offer ${summary.offerDigest} was accepted.`,
			verdict.reasons,
		);
	}
	return {
		kind: "authorized",
		offer: authorized(project, journal, decision, runtime),
	};
}
