import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	attachBundle,
	type ClaimCommand,
	type ClaimCoordinatorState,
	ClaimError,
	type ClaimEvent,
	type ClaimItem,
	claimAtomicityOf,
	initialState,
	reduce,
} from "../src/index.js";

type ClaimContract = Readonly<{
	interactions: readonly Readonly<{
		description: string;
		request: Readonly<{ body: { commands: readonly ClaimCommand[] } }>;
		response: Readonly<{ status: number; body: object }>;
	}>[];
}>;

const FENCE = "fence-1";
const ACCEPTED_AT = Date.UTC(2026, 7, 8, 12);
const LEASE_ENDS_AT = Date.UTC(2026, 7, 11, 12);
const DATABASE = {
	id: "claim-item-db",
	subjectRef: "resource:neon/db-1",
	providerId: "neon",
	claimStrategyRef: "claim.neon.database/v1",
	verificationRef: "verify.neon.database/v1",
};
const SITE = {
	id: "claim-item-web",
	subjectRef: "resource:netlify/site-1",
	providerId: "netlify",
	claimStrategyRef: "claim.netlify.site/v1",
	verificationRef: "verify.netlify.site/v1",
};
const pact: ClaimContract = JSON.parse(
	readFileSync(
		new URL(
			"../contracts/pacts/claim-coordinator-strategy.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);

function apply(
	start: ClaimCoordinatorState,
	commands: readonly ClaimCommand[],
) {
	let state = start;
	const events: ClaimEvent[] = [];
	for (const command of commands) {
		const step = reduce(state, command, { fencingToken: FENCE });
		state = step.state;
		events.push(...step.events);
	}
	return { state, events };
}

function claimableDeployment(): ClaimCoordinatorState {
	const items = [DATABASE, SITE].map(
		(subject): ClaimItem => ({
			...subject,
			subjectKind: "resource",
			mode: "resource-claim",
			continuity: {
				endpoint: "preserved",
				data: "preserved",
				credentials: "rotated",
			},
			creatorAuthorityAfterClaim: "unknown",
			postClaimActions: ["rotate-binding"],
			completedPostClaimActions: [],
			status: "pending",
		}),
	);
	const { state } = apply(initialState("deployment-1", FENCE), [
		{
			kind: "AcceptDeploymentOffer",
			offerId: "offer-1",
			offerDigest: "sha256:offer",
			acceptedAt: ACCEPTED_AT,
		},
		{
			kind: "ReserveGuestLease",
			lease: {
				schemaVersion: "hobo.guest-lease/v1",
				id: "lease-1",
				subjectRef: "deployment-1",
				bootstrapStrategyRef: "bootstrap.sponsor/v1",
				bootstrapClass: "sponsor",
				createdAt: ACCEPTED_AT,
				expiresAt: LEASE_ENDS_AT,
				renewable: false,
				renewalCount: 0,
				cleanupPolicy: "delete",
				status: "active",
				fencingToken: FENCE,
			},
		},
		...items.map(
			({ subjectRef, subjectKind, providerId }): ClaimCommand => ({
				kind: "RecordProvisionedSubject",
				subjectRef,
				subjectKind,
				providerId,
				idempotencyKey: subjectRef,
			}),
		),
	]);
	return attachBundle(state, {
		schemaVersion: "hobo.claim-bundle/v1",
		id: "bundle-1",
		deploymentRef: "deployment-1",
		items,
		dependencyEdges: [],
		atomicity: claimAtomicityOf(items),
		compensation: {
			onTimeout: "destroy",
			onPartialClaim: "continue-and-repair",
		},
		status: "pending",
	});
}

function answer(commands: readonly ClaimCommand[]) {
	try {
		const { state, events } = apply(claimableDeployment(), commands);
		return {
			status: 200,
			body: { lifecycle: state.lifecycle, items: state.bundle?.items, events },
		};
	} catch (error) {
		if (!(error instanceof ClaimError)) throw error;
		return { status: 409, body: { code: error.code } };
	}
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request.body.commands)).toMatchObject(response);
});
