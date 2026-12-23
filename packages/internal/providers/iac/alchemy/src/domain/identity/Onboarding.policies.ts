import * as Domain from "@alchemy.run/domain";
import {
	providerIssuedId,
	requireAccessEnded,
	revocationUnknown,
	revoked,
} from "@hobo/core/revocation";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { AuthSession, AuthSessionRevoked } from "./AuthSession.aggregate.js";
import {
	AuthWorkspace,
	BetterAuthIssuerConfigured,
	SigningKeyRotated,
} from "./AuthWorkspace.aggregate.js";
import {
	BootstrapAuthWorkspace,
	bootstrapRunId,
} from "./BootstrapAuthWorkspace.saga.js";
import { BetterAuthIssuerPort } from "./ExternalSystems.js";
import { ConfigurationVersion } from "./ids.js";

export class StartBootstrapPolicy extends Domain.Policy(
	"StartBootstrapPolicy",
	{
		from: AuthWorkspace,
		on: [BetterAuthIssuerConfigured, SigningKeyRotated],
	},
) {}

export const StartBootstrapPolicyLive = StartBootstrapPolicy.toLayer(
	Effect.gen(function* () {
		const bootstrap = yield* BootstrapAuthWorkspace;

		return Effect.fn(function* ({ source, event, envelope }) {
			const configurationVersion = ConfigurationVersion.make(envelope.seq);
			yield* bootstrap.start(bootstrapRunId(source.id, configurationVersion), {
				workspaceId: source.id,
				configurationVersion,
				profileName: event.profileName,
				stage: event.stage,
				vaultProvider: event.vaultProvider,
				signingKeyLocator: event.signingKeyLocator,
				issuerOrigin: event.issuerOrigin,
				basePath: event.basePath,
				storageKind: event.storageKind,
			});
		});
	}),
);

export class SessionRevocationPolicy extends Domain.Policy(
	"SessionRevocationPolicy",
	{
		from: AuthSession,
		on: [AuthSessionRevoked],
	},
) {}

export const SessionRevocationPolicyLive = SessionRevocationPolicy.toLayer(
	Effect.gen(function* () {
		const issuer = yield* BetterAuthIssuerPort;

		return Effect.fn(function* ({ event }) {
			const outcome = yield* issuer
				.revokeSessionHandle({
					workspaceId: event.workspaceId,
					issuerOrigin: event.issuerOrigin,
					handleDigest: event.handleDigest,
					reason: event.reason,
				})
				.pipe(
					Effect.map((answer) =>
						answer.revoked
							? revoked(providerIssuedId(event.handleDigest))
							: revocationUnknown(
									`the issuer did not revoke session ${event.handleDigest}`,
								),
					),
					Effect.catchTag("IssuerSessionInvalid", (refusal) =>
						Effect.succeed(
							revocationUnknown(
								`the issuer refused to revoke session ${refusal.handleDigest}: ${refusal.reason}`,
							),
						),
					),
				);
			yield* Effect.sync(() => requireAccessEnded(outcome));
		});
	}),
	{
		retry: Schedule.max([Schedule.exponential("1 second"), Schedule.recurs(4)]),
	},
);
