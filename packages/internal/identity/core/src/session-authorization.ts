import {
	checkEndUserSessionGrant,
	checkSessionRequest,
	type ParsedEndUserSessionGrant,
	type ParsedSessionRequest,
} from "./_generated/cue/session_authorization/parse.js";
import type { PrincipalRef } from "./attestation.js";
import type { ScopeEntry } from "./identity-service.js";

export type SessionBinding = Readonly<{
	issuer: string;
	audience: string;
	relay: string;
	tenant: string;
	project: string;
	owner: string;
	actor: PrincipalRef;
	version: number;
}>;

export type SessionRequest = SessionBinding &
	Readonly<{
		handle: string;
		port: string;
		resource: string;
		verb: string;
	}>;

export type SessionGrant = SessionBinding &
	Readonly<{
		expiresAtMs: number;
		revoked: boolean;
		scope: readonly ScopeEntry[];
		delegation?: Readonly<{
			expiresAtMs: number;
			revoked: boolean;
			scope: readonly ScopeEntry[];
		}>;
	}>;

export interface SessionAuthority {
	verify(handle: string): Promise<SessionGrant | null>;
}

function permits(
	scope: ParsedEndUserSessionGrant["scope"],
	request: ParsedSessionRequest,
): boolean {
	return scope.some(
		(entry) =>
			entry.port === request.port &&
			entry.resource === request.resource &&
			entry.verbs.includes(request.verb),
	);
}

function bindingOf(binding: SessionBinding) {
	const { issuer, audience, relay, tenant, project, owner, actor, version } =
		binding;
	return {
		issuer,
		audience,
		relay,
		tenant,
		project,
		owner,
		actor: { kind: actor?.kind, id: actor?.id },
		version,
	};
}

function boundsOf(
	bounds: Pick<SessionGrant, "expiresAtMs" | "revoked" | "scope">,
) {
	return {
		expiresAtMs: bounds.expiresAtMs,
		revoked: bounds.revoked,
		scope: (bounds.scope ?? []).map(({ port, resource, verbs }) => ({
			port,
			resource,
			verbs: verbs ?? [],
		})),
	};
}

function parseRequest(request: SessionRequest) {
	const { handle, port, resource, verb } = request;
	return checkSessionRequest({
		...bindingOf(request),
		handle,
		port,
		resource,
		verb,
	});
}

function parseGrant(grant: SessionGrant | null) {
	if (!grant) return undefined;
	const record = { ...bindingOf(grant), ...boundsOf(grant) };
	return checkEndUserSessionGrant(
		grant.actor?.kind === "agent" && grant.delegation
			? { ...record, delegation: boundsOf(grant.delegation) }
			: record,
	);
}

const BOUND_FIELDS = [
	"issuer",
	"audience",
	"tenant",
	"project",
	"relay",
	"owner",
	"version",
] as const;

function permitted(
	request: ParsedSessionRequest,
	grant: ParsedEndUserSessionGrant,
	time: number,
): boolean {
	if (
		grant.revoked ||
		grant.expiresAtMs <= time ||
		BOUND_FIELDS.some((field) => grant[field] !== request[field]) ||
		grant.actor.kind !== request.actor.kind ||
		grant.actor.id !== request.actor.id ||
		!permits(grant.scope, request)
	)
		return false;
	const origin = URL.parse(grant.relay);
	if (origin?.protocol !== "https:" || origin.origin !== grant.relay)
		return false;
	switch (grant.actor.kind) {
		case "user":
			return grant.actor.id === grant.owner;
		case "service":
		case "workload":
			return request.port !== "inference";
		case "agent":
			return (
				grant.delegation?.revoked === false &&
				grant.delegation.expiresAtMs > time &&
				permits(grant.delegation.scope, request)
			);
	}
}

export async function authorizeSession(
	request: SessionRequest,
	authority: SessionAuthority,
	now: () => number = Date.now,
): Promise<"authorized" | "denied" | "unavailable"> {
	const requested = parseRequest(request);
	if (!requested.ok) return "denied";
	try {
		const granted = parseGrant(await authority.verify(request.handle));
		const time = now();
		return granted?.ok &&
			Number.isSafeInteger(time) &&
			permitted(requested.value, granted.value, time)
			? "authorized"
			: "denied";
	} catch {
		return "unavailable";
	}
}
