import type { AuthMdDiscovery } from "./discovery.js";
import { assertGrantTypeSupported, CLAIM_GRANT_TYPE } from "./discovery.js";
import { authMdError } from "./errors.js";
import type { HttpPort } from "./http.js";
import { requestJsonOutcome } from "./http.js";
import {
	type AuthMdJsonObject,
	authMdJsonNumber,
	authMdJsonObject,
	authMdJsonString,
} from "./json.js";
import type { SensitiveRef } from "./redaction.js";
import { createSensitive, discloseSensitive } from "./redaction.js";
import type {
	AgentRegistration,
	ClaimGrant,
	IdentityCredential,
} from "./registration.js";
import { identityCredential, materialHandle } from "./registration.js";
import { parseTokenGrant } from "./token-response.js";
import type {
	HttpsUrl,
	Instant,
	RegistrationRef,
	Scope,
	SessionBinding,
} from "./types.js";
import {
	instantFrom,
	parseHttpsUrl,
	parseInstant,
	scopesAddedBy,
	scopesSubsetOf,
	sessionBindingMismatches,
} from "./types.js";

/**
 * The pointer a ClaimBundle carries. Deliberately plain strings/booleans: it
 * crosses package boundaries and gets persisted, so it holds no branded types
 * and, above all, no material.
 */
// domain-view: parsed derived type; wire form is AgentPrincipalClaimRefRecord in data-models/auth_md.proto.
export interface AgentPrincipalClaimRef {
	readonly protocol: "auth.md" | "custom";
	readonly registrationRef: string;
	readonly preClaimScopes: readonly string[];
	readonly postClaimScopes: readonly string[];
	readonly rotateAfterInfrastructureClaim: boolean;
}

/** Explicit, attributable human consent to widen scopes. */
export interface HumanAuthorization {
	readonly authorizedScopes: readonly Scope[];
	readonly authorizedBy: string;
	readonly authorizedAt: Instant;
}

export interface ClaimInitiation {
	readonly registrationRef: RegistrationRef;
	readonly claimAttemptRef: string;
	readonly claimUrl: HttpsUrl;
	readonly userCode: SensitiveRef<"claim-user-code">;
	readonly humanSubject: string;
	readonly expiresAt: Instant;
	readonly intervalSeconds: number;
	readonly requestedPostClaimScopes: readonly Scope[];
}

export interface ClaimedAgentPrincipal {
	readonly registrationRef: RegistrationRef;
	readonly phase: "human-bound";
	readonly humanSubject: string;
	readonly binding: SessionBinding;
	readonly preClaimScopes: readonly Scope[];
	readonly postClaimScopes: readonly Scope[];
	readonly claimedAt: Instant;
	readonly rotateAfterInfrastructureClaim: boolean;
	readonly rotationSatisfied: boolean;
}

export type ClaimPollResult =
	| { readonly status: "pending"; readonly retryAfterSeconds: number }
	| {
			readonly status: "claimed";
			readonly principal: ClaimedAgentPrincipal;
			readonly credential: IdentityCredential;
	  };

export type ClaimableRegistration = Pick<
	AgentRegistration,
	"registrationRef" | "postClaimScopesOffered" | "claim"
>;

export interface InitiateHumanClaimOptions {
	readonly port: HttpPort;
	readonly registration: ClaimableRegistration;
	readonly email: string;
	readonly requestedPostClaimScopes: readonly Scope[];
	readonly now?: () => Date;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/u;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const SLOW_DOWN_INCREMENT_SECONDS = 5;

function requireClaim(registration: ClaimableRegistration): ClaimGrant {
	if (registration.claim === undefined)
		throw authMdError(
			"AUTHMD_REGISTRATION_UNSUPPORTED",
			"the registration carries no claim_url and claim_token",
			{ registrationRef: registration.registrationRef },
		);
	return registration.claim;
}

function positiveSeconds(value: AuthMdJsonObject[string] | undefined) {
	return authMdJsonNumber(value) && Number.isFinite(value) && value > 0
		? value
		: undefined;
}

export async function initiateHumanClaim(
	options: InitiateHumanClaimOptions,
): Promise<ClaimInitiation> {
	const { registration } = options;
	const claim = requireClaim(registration);
	if (!EMAIL_PATTERN.test(options.email))
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"a claim ceremony needs the email of the human who will claim the agent",
			{ registrationRef: registration.registrationRef },
		);
	if (
		!scopesSubsetOf(
			options.requestedPostClaimScopes,
			registration.postClaimScopesOffered,
		)
	)
		throw authMdError(
			"AUTHMD_SCOPE_WIDENING_DENIED",
			"requested post-claim scopes exceed the post_claim_scopes the service offered",
			{
				requested: options.requestedPostClaimScopes.join(" "),
				offered: registration.postClaimScopesOffered.join(" "),
			},
		);

	const outcome = await requestJsonOutcome(options.port, claim.claimEndpoint, {
		method: "POST",
		rejectRedirects: true,
		jsonBody: {
			claim_token: discloseSensitive(claim.claimToken),
			email: options.email,
		},
	});
	if (!outcome.ok)
		throw authMdError(
			outcome.error === "claimed_or_in_flight"
				? "AUTHMD_REGISTRATION_UNSUPPORTED"
				: outcome.error === "invalid_claim_token" ||
						outcome.error === "claim_expired"
					? "AUTHMD_CLAIM_EXPIRED"
					: "AUTHMD_DISCOVERY_FAILED",
			`claim initiation was refused with ${outcome.error}`,
			{
				registrationRef: registration.registrationRef,
				error: outcome.error,
			},
		);

	const record = authMdJsonObject(outcome.body, "claim initiation response");
	if (record.registration_id !== registration.registrationRef)
		throw authMdError(
			"AUTHMD_ASSERTION_INVALID",
			"claim initiation answered for another registration",
			{ registrationRef: registration.registrationRef },
		);
	if (record.status !== "initiated")
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"claim initiation did not report status initiated",
			{ registrationRef: registration.registrationRef },
		);
	const attempt = authMdJsonObject(record.claim_attempt, "claim_attempt");
	const userCode = attempt.user_code;
	if (!authMdJsonString(userCode) || userCode.length === 0)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"claim_attempt carried no user_code",
			{ registrationRef: registration.registrationRef },
		);
	const claimAttemptRef = record.claim_attempt_id;
	if (!authMdJsonString(claimAttemptRef) || claimAttemptRef.length === 0)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"claim initiation carried no claim_attempt_id",
			{ registrationRef: registration.registrationRef },
		);
	const now = (options.now ?? (() => new Date()))();
	const attemptExpiry = parseInstant(record.expires_at, "expires_at");
	const userCodeSeconds = positiveSeconds(attempt.expires_in);
	const expiresAt =
		userCodeSeconds === undefined
			? attemptExpiry
			: instantFrom(
					new Date(
						Math.min(
							Date.parse(attemptExpiry),
							now.getTime() + userCodeSeconds * 1000,
						),
					),
				);

	return Object.freeze({
		registrationRef: registration.registrationRef,
		claimAttemptRef,
		claimUrl: parseHttpsUrl(attempt.verification_uri, "verification_uri"),
		userCode: createSensitive(
			"claim-user-code",
			userCode,
			materialHandle(registration.registrationRef, claimAttemptRef),
		),
		humanSubject: options.email,
		expiresAt,
		intervalSeconds:
			positiveSeconds(attempt.interval) ?? DEFAULT_POLL_INTERVAL_SECONDS,
		requestedPostClaimScopes: options.requestedPostClaimScopes,
	});
}

export interface PollHumanClaimOptions {
	readonly port: HttpPort;
	readonly discovery: AuthMdDiscovery;
	readonly initiation: ClaimInitiation;
	readonly registration: AgentRegistration;
	readonly humanAuthorization?: HumanAuthorization;
	readonly now?: () => Date;
}

export async function pollHumanClaim(
	options: PollHumanClaimOptions,
): Promise<ClaimPollResult> {
	const { registration, initiation } = options;
	const claim = requireClaim(registration);
	const now = instantFrom((options.now ?? (() => new Date()))());
	if (Date.parse(now) >= Date.parse(initiation.expiresAt))
		throw authMdError(
			"AUTHMD_CLAIM_EXPIRED",
			"the human claim window closed before the claim completed",
			{
				registrationRef: initiation.registrationRef,
				expiresAt: initiation.expiresAt,
			},
		);
	const authorizationServer = options.discovery.authorizationServer;
	assertGrantTypeSupported(authorizationServer, CLAIM_GRANT_TYPE);

	const outcome = await requestJsonOutcome(
		options.port,
		authorizationServer.tokenEndpoint,
		{
			method: "POST",
			rejectRedirects: true,
			formBody: {
				grant_type: CLAIM_GRANT_TYPE,
				claim_token: discloseSensitive(claim.claimToken),
			},
		},
	);
	if (!outcome.ok) {
		if (outcome.error === "authorization_pending")
			return {
				status: "pending",
				retryAfterSeconds: initiation.intervalSeconds,
			};
		if (outcome.error === "slow_down")
			return {
				status: "pending",
				retryAfterSeconds:
					initiation.intervalSeconds + SLOW_DOWN_INCREMENT_SECONDS,
			};
		throw authMdError(
			outcome.error === "expired_token"
				? "AUTHMD_CLAIM_EXPIRED"
				: outcome.error === "invalid_grant"
					? "AUTHMD_REVOKED"
					: "AUTHMD_DISCOVERY_FAILED",
			`claim polling ended with ${outcome.error}`,
			{ registrationRef: initiation.registrationRef, error: outcome.error },
		);
	}

	const record = authMdJsonObject(outcome.body, "claim token response");
	const grant = parseTokenGrant(record, registration.postClaimScopesOffered);
	const postClaimScopes = resolveClaimScopes({
		preClaimScopes: registration.preClaimScopes,
		grantedScopes: grant.scopes,
		...(options.humanAuthorization !== undefined && {
			humanAuthorization: options.humanAuthorization,
		}),
	});
	return {
		status: "claimed",
		principal: Object.freeze({
			registrationRef: registration.registrationRef,
			phase: "human-bound" as const,
			humanSubject: initiation.humanSubject,
			binding: registration.binding,
			preClaimScopes: registration.preClaimScopes,
			postClaimScopes,
			claimedAt: now,
			rotateAfterInfrastructureClaim: true,
			rotationSatisfied: false,
		}),
		credential: identityCredential(
			registration.registrationRef,
			record.identity_assertion,
			record.assertion_expires,
		),
	};
}

export interface ResolveClaimScopesInput {
	readonly preClaimScopes: readonly Scope[];
	readonly grantedScopes: readonly Scope[];
	readonly humanAuthorization?: HumanAuthorization;
}

/**
 * The widening gate. Scopes at or below the pre-claim set pass. Anything
 * above must appear in an explicit human authorization; otherwise the claim
 * is refused rather than quietly accepted at the wider set.
 */
export function resolveClaimScopes(
	input: ResolveClaimScopesInput,
): readonly Scope[] {
	const widened = scopesAddedBy(input.grantedScopes, input.preClaimScopes);
	if (widened.length === 0) return input.grantedScopes;

	const authorization = input.humanAuthorization;
	if (
		authorization === undefined ||
		!scopesSubsetOf(widened, authorization.authorizedScopes)
	) {
		throw authMdError(
			"AUTHMD_SCOPE_WIDENING_DENIED",
			"post-claim scopes widen past the pre-claim set without explicit human authorization",
			{
				preClaim: input.preClaimScopes.join(" "),
				granted: input.grantedScopes.join(" "),
				widened: widened.join(" "),
				authorizedBy: authorization?.authorizedBy ?? "none",
			},
		);
	}
	return input.grantedScopes;
}

/** Build the ClaimBundle-facing pointer. Contains no branded types, no material. */
export function toAgentPrincipalClaimRef(
	principal: ClaimedAgentPrincipal,
	protocol: "auth.md" | "custom" = "auth.md",
): AgentPrincipalClaimRef {
	return Object.freeze({
		protocol,
		registrationRef: principal.registrationRef,
		preClaimScopes: Object.freeze([...principal.preClaimScopes]),
		postClaimScopes: Object.freeze([...principal.postClaimScopes]),
		rotateAfterInfrastructureClaim: principal.rotateAfterInfrastructureClaim,
	});
}

/** Pre-claim pointer: registered, not yet claimed, so post-claim scopes are empty. */
export function preClaimAgentPrincipalClaimRef(
	registration: AgentRegistration,
	rotateAfterInfrastructureClaim = true,
	protocol: "auth.md" | "custom" = "auth.md",
): AgentPrincipalClaimRef {
	return Object.freeze({
		protocol,
		registrationRef: registration.registrationRef,
		preClaimScopes: Object.freeze([...registration.preClaimScopes]),
		postClaimScopes: Object.freeze([]),
		rotateAfterInfrastructureClaim,
	});
}

/** Fail closed when a later call arrives under a different four-part binding. */
export function assertBindingMatches(
	expected: SessionBinding,
	actual: SessionBinding,
	registrationRef: string,
): void {
	const mismatches = sessionBindingMismatches(expected, actual);
	if (mismatches.length > 0) {
		throw authMdError(
			"AUTHMD_ASSERTION_INVALID",
			"pre-claim authorization is bound to a different session, tenant/project, audience, or service",
			{ registrationRef, mismatches: mismatches.join(" ") },
		);
	}
}
