import type { ClaimedAgentPrincipal } from "./claim.js";
import type { AuthMdDiscovery } from "./discovery.js";
import { authMdError } from "./errors.js";
import type { HttpPort } from "./http.js";
import type { MaterialLocator, SensitiveRef } from "./redaction.js";
import { forgetSensitive } from "./redaction.js";
import type {
	AgentRegistration,
	IdentityCredential,
	RegisterAnonymousAgentOptions,
} from "./registration.js";
import { registerAnonymousAgent } from "./registration.js";
import type { InfrastructurePhase } from "./state-machines.js";
import { advanceAgentPrincipal } from "./state-machines.js";
import {
	type AgentAccessToken,
	exchangeAgentAccessToken,
	revokeAgentAccessToken,
} from "./token-exchange.js";
import type { Instant, RegistrationRef, SessionBinding } from "./types.js";
import { instantFrom } from "./types.js";

export type RotationReason = "infrastructure-claim" | "revocation" | "operator";

// domain-view:
export interface AccessTokenRotation {
	readonly registrationRef: RegistrationRef;
	readonly previousAccessTokenLocator?: MaterialLocator;
	readonly currentAccessTokenLocator: MaterialLocator;
	readonly rotatedAt: Instant;
	readonly reason: RotationReason;
}

export interface RotationOutcome {
	readonly rotation: AccessTokenRotation;
	readonly accessToken: AgentAccessToken;
	readonly principal: ClaimedAgentPrincipal;
}

export interface RevokedAgentPrincipal {
	readonly registrationRef: RegistrationRef;
	readonly phase: "revoked";
	readonly revokedAt: Instant;
	readonly reason: RotationReason;
	readonly binding: SessionBinding;
}

export type AgentPrincipal = ClaimedAgentPrincipal | RevokedAgentPrincipal;

export function requiresRotation(
	principal: ClaimedAgentPrincipal,
	infrastructure: InfrastructurePhase,
): boolean {
	return (
		infrastructure === "owner-controlled" &&
		principal.rotateAfterInfrastructureClaim &&
		!principal.rotationSatisfied
	);
}

export function assertManagementAccess(input: {
	readonly principal: AgentPrincipal;
	readonly infrastructure: InfrastructurePhase;
}): void {
	if (input.principal.phase === "revoked")
		throw authMdError(
			"AUTHMD_REVOKED",
			"the agent principal is revoked; management access is refused",
			{ registrationRef: input.principal.registrationRef },
		);
	if (requiresRotation(input.principal, input.infrastructure))
		throw authMdError(
			"AUTHMD_ROTATION_REQUIRED",
			"infrastructure is owner-controlled; rotate agent credentials before continuing management access",
			{ registrationRef: input.principal.registrationRef },
		);
}

export async function rotateAgentCredentials(input: {
	readonly port: HttpPort;
	readonly discovery: AuthMdDiscovery;
	readonly registration: AgentRegistration;
	readonly principal: ClaimedAgentPrincipal;
	readonly credential?: IdentityCredential;
	readonly currentAccessToken?: SensitiveRef<"access-token">;
	readonly reason?: RotationReason;
	readonly now?: () => Date;
}): Promise<RotationOutcome> {
	if (input.principal.phase !== "human-bound")
		throw authMdError(
			"AUTHMD_REVOKED",
			"only a human-bound principal can rotate credentials",
			{ registrationRef: input.principal.registrationRef },
		);
	const reason = input.reason ?? "infrastructure-claim";
	if (input.currentAccessToken !== undefined) {
		await revokeAgentAccessToken({
			port: input.port,
			discovery: input.discovery,
			accessToken: input.currentAccessToken,
		});
		forgetSensitive(input.currentAccessToken);
	}
	const accessToken = await exchangeAgentAccessToken({
		port: input.port,
		discovery: input.discovery,
		registration: input.registration,
		principal: input.principal,
		...(input.credential !== undefined && { credential: input.credential }),
		...(input.now !== undefined && { now: input.now }),
	});
	const rotation: AccessTokenRotation = {
		registrationRef: input.principal.registrationRef,
		currentAccessTokenLocator: accessToken.accessToken.locator,
		rotatedAt: accessToken.issuedAt,
		reason,
	};
	if (input.currentAccessToken !== undefined)
		Object.assign(rotation, {
			previousAccessTokenLocator: input.currentAccessToken.locator,
		});
	return {
		rotation: Object.freeze(rotation),
		accessToken,
		principal: Object.freeze({ ...input.principal, rotationSatisfied: true }),
	};
}

export async function revokeAgentPrincipal(input: {
	readonly principal: ClaimedAgentPrincipal | AgentRegistration;
	readonly credential?: IdentityCredential;
	readonly accessToken?: Readonly<{
		port: HttpPort;
		discovery: AuthMdDiscovery;
		token: SensitiveRef<"access-token">;
	}>;
	readonly reason?: RotationReason;
	readonly now?: () => Date;
}): Promise<RevokedAgentPrincipal> {
	const reason = input.reason ?? "revocation";
	advanceAgentPrincipal(input.principal.phase, "revoke");
	if (input.accessToken !== undefined) {
		await revokeAgentAccessToken({
			port: input.accessToken.port,
			discovery: input.accessToken.discovery,
			accessToken: input.accessToken.token,
		});
		forgetSensitive(input.accessToken.token);
	}
	if (input.credential !== undefined)
		forgetSensitive(input.credential.identityAssertion);
	return Object.freeze({
		registrationRef: input.principal.registrationRef,
		phase: "revoked" as const,
		revokedAt: instantFrom((input.now ?? (() => new Date()))()),
		reason,
		binding: input.principal.binding,
	});
}

export async function reRegisterAfterRevocation(input: {
	readonly revoked: RevokedAgentPrincipal;
	readonly registration: RegisterAnonymousAgentOptions;
}): Promise<AgentRegistration> {
	advanceAgentPrincipal(input.revoked.phase, "reRegister");
	const registration = await registerAnonymousAgent(input.registration);
	if (registration.registrationRef === input.revoked.registrationRef)
		throw authMdError(
			"AUTHMD_REVOKED",
			"re-registration reused the revoked registration reference",
			{ registrationRef: input.revoked.registrationRef },
		);
	return registration;
}
