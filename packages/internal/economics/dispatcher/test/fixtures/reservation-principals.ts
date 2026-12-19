import {
	createFixtureHostAttestor,
	IdentityService,
} from "@hobo/identity-core";
import {
	type ConfirmRequest,
	createReservationLedger,
	type Principal,
	type PrincipalAt,
	type ReclaimRequest,
	type ReleaseRequest,
	type ReservationCapability,
	type ReservationLedger,
	type ReservationUse,
	type ReserveRequest,
	type StartRequest,
} from "../../src/dispatcher.js";

export const PRINCIPAL_NOW = "2026-06-27T00:00:00.000Z";
const IMAGE_DIGEST =
	"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CODE_DIGEST =
	"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DISPATCH_SCOPE = {
	port: "dispatch",
	resource: "reservations",
	verbs: ["reserve"],
};

export const identityService = new IdentityService({
	issuerUrl: "https://identity.dispatch.example",
	genesisKeyId: "dispatch-genesis",
	ttlSeconds: 86_400 * 365,
});
const issued = new Map<string, Promise<Principal>>();

export type PrincipalSpec = Readonly<{
	tenant: string;
	agentName: string;
	audience: string;
}>;

export const OWNER: PrincipalSpec = {
	tenant: "tenant-a",
	agentName: "dispatch-owner",
	audience: "hobo-dispatch",
};

export function issuePrincipal(
	spec: PrincipalSpec = OWNER,
): Promise<Principal> {
	const key = `${spec.tenant}\u0000${spec.agentName}\u0000${spec.audience}`;
	const known = issued.get(key);
	if (known) return known;
	const pending = issue(spec);
	issued.set(key, pending);
	return pending;
}

async function issue(spec: PrincipalSpec): Promise<Principal> {
	const nowMs = Date.parse(PRINCIPAL_NOW);
	const attestor = createFixtureHostAttestor({ hostId: "host-dispatch-1" });
	const parentPrincipal = { kind: "user", id: "user:platform-admin" };
	const document = await attestor.createDocument({
		launchMeasurement: {
			runId: `run-${spec.tenant}-${spec.agentName}-${spec.audience}`,
			tenant: spec.tenant,
			parentPrincipal,
			codeVersion: { digest: CODE_DIGEST, version: "git:fixture" },
			componentImageDigest: IMAGE_DIGEST,
			hostId: "host-dispatch-1",
			issuedAt: new Date(nowMs - 30_000).toISOString(),
			expiresAt: new Date(nowMs + 60_000).toISOString(),
			nonce: `nonce-${spec.tenant}-${spec.agentName}-${spec.audience}`,
			isolationTier: "firecracker-microvm",
		},
		claimed: { tenant: spec.tenant, parentPrincipal },
	});
	const result = await identityService.issueSvidFromAttestation({
		attestationDocument: document,
		requestedScope: DISPATCH_SCOPE,
		audience: spec.audience,
		agentName: spec.agentName,
		hostPublicKeys: attestor.publicKeys(),
		knownImageDigests: [IMAGE_DIGEST],
		now: PRINCIPAL_NOW,
	});
	if (result.status !== "issued")
		throw new Error(`fixture principal was not issued: ${result.reason}`);
	return result.svid;
}

export const ownerPrincipal = await issuePrincipal(OWNER);
export const ownerRecord = {
	subject: ownerPrincipal.authority.subject,
	tenant: ownerPrincipal.authority.tenant,
	namespace: ownerPrincipal.authority.namespace,
};
export const ownerUse = { principal: ownerPrincipal, now: PRINCIPAL_NOW };

export function ownedLedger(
	view: Parameters<typeof createReservationLedger>[0],
	principal: Principal = ownerPrincipal,
) {
	return holderOf(
		createReservationLedger(view, { identity: identityService }),
		principal,
	);
}

type ByReservationId<Request extends ReservationUse> = Omit<
	Request,
	keyof ReservationUse
> & { reservationId: string };

export function holderOf(
	ledger: ReservationLedger,
	principal: Principal,
	now: string = PRINCIPAL_NOW,
) {
	const held = new Map<string, ReservationCapability>();
	const capabilityFor = (reservationId: string) => {
		const kept = held.get(reservationId);
		if (kept) return kept;
		const reclaimed = ledger.reclaim({ reservationId, principal, now });
		return reclaimed.ok ? reclaimed.capability : undefined;
	};
	const use = <Request extends ReservationUse>({
		reservationId,
		...rest
	}: ByReservationId<Request>) => ({
		...rest,
		reservation: capabilityFor(reservationId),
		principal,
		now,
	});
	return {
		ledger,
		principal,
		snapshot: () => ledger.snapshot(),
		events: () => ledger.events(),
		expire: (request: { now: string }) => ledger.expire(request),
		reclaim: (request: ReclaimRequest) => ledger.reclaim(request),
		reserve(request: Omit<ReserveRequest, keyof PrincipalAt>) {
			const result = ledger.reserve({ ...request, principal, now });
			if (result.ok) held.set(result.reservationId, result.capability);
			return result;
		},
		start: (request: ByReservationId<StartRequest>) =>
			ledger.start(use<StartRequest>(request)),
		confirm: (request: ByReservationId<ConfirmRequest>) =>
			ledger.confirm(use<ConfirmRequest>(request)),
		release: (request: ByReservationId<ReleaseRequest>) =>
			ledger.release(use<ReleaseRequest>(request)),
	};
}
