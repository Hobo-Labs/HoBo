import type { ClaimBundle } from "@hobo/claims";
import {
	parseSecretSource,
	readSecretSource,
	type SecretSource,
} from "@hobo/cli-shell";
import type { CommandModule, YardRuntime, YardSession } from "@hobo/commands";
import {
	createFixtureSession,
	DEFAULT_TENANT,
	deploymentIdFor,
	loadSession,
} from "@hobo/commands";
import {
	CLOUD_EVENTS,
	collectStream,
	currentFenceToken,
	deploymentClaimed,
	deploymentViewProjection,
} from "@hobo/control-plane";
import type { PrincipalRef } from "@hobo-labs/core";
import { markAuthMdInfrastructureClaim } from "./auth-md-command.js";
import { defaultHoboHome } from "./bare-metal-yard.js";
import {
	type BrokerDiscoveryClient,
	createBrokerDiscoveryClient,
} from "./broker-discovery.js";
import {
	createMockRemoteBrokerState,
	createRemoteBrokerClient,
	type MockRemoteBrokerState,
	type RemoteBrokerClient,
	RemoteBrokerClientError,
} from "./broker-remote-client.js";
import { resolveBrokerUriFromFlags } from "./broker-target.js";
import type { ClaimOwnershipVerifier } from "./claim-ceremony.js";
import {
	claimFailure,
	runClaimCeremony,
	trialClosedRefusal,
} from "./claim-ceremony.js";
import {
	type ClaimPlaneSnapshot,
	claimStatusView,
	loadClaimState,
	trialAwaitsOwner,
	trialIsClosed,
} from "./claim-plane.js";
import {
	type CredentialPresenter,
	createCredentialPresenter,
	resolveAgentPrincipal,
} from "./credential-presenter.js";
import { IMPORT_ACTOR } from "./import-command.js";
import { isJsonString } from "./json.js";
import { forgetClaimToken, savedClaimTokenFile } from "./owner-claim-token.js";

const unownedPrincipals = new Set([
	createFixtureSession().principal.id,
	IMPORT_ACTOR.id,
]);

async function claimStanding(
	store: YardRuntime["store"],
	stream: string,
	session: YardSession | null,
) {
	const history = await collectStream(store, stream);
	const claim = history
		.filter(({ type }) => type === CLOUD_EVENTS.DeploymentClaimed)
		.at(-1);
	const tenant = history[0]?.tenant ?? DEFAULT_TENANT;
	const principal = session?.tenant === tenant ? session.principal : undefined;
	const canCorrect =
		principal !== undefined && !unownedPrincipals.has(principal.id);
	return {
		tenant,
		principal,
		canCorrect,
		claimedBy: claim?.actor?.id,
		correctable:
			canCorrect &&
			claim?.actor?.kind === principal.kind &&
			claim.actor.id === principal.id,
	};
}

export interface ClaimCommandDeps {
	// The shared Yard runtime whose durable log carries the deployment. The
	// composed CLI injects the same runtime `up` writes to.
	readonly fetchImpl?: typeof fetch;
	readonly runtime?: YardRuntime;
	readonly discovery?: BrokerDiscoveryClient;
	readonly presenter?: CredentialPresenter;
	readonly createRemoteClient?: (brokerUri: string) => RemoteBrokerClient;
	readonly mockRemote?: MockRemoteBrokerState;
	readonly env?: NodeJS.ProcessEnv;
	readonly ownerAbsent?: boolean;
	readonly now?: () => number;
	readonly bundle?: ClaimBundle;
	readonly verifyOwnership?: ClaimOwnershipVerifier;
	readonly readTokenFile?: (
		source: SecretSource,
		cwd: string,
	) => Promise<string>;
}

export function readClaimTokenFile(
	source: SecretSource,
	cwd: string,
): Promise<string> {
	return readSecretSource("--token-file", source, {
		cwd,
		stdin: process.stdin,
	});
}

// `hobo claim` — bind an anonymous deployment to an account WITHOUT
// re-provisioning. Local: appends `deployment.Claimed` on the event store.
// Remote: exchanges claim token with target broker; preserves resources/URL.
//
// Optional human WebAuthn/passkey step-up is human-only (agents never hold
// passkeys). HONEST SCOPE: WebAuthn ceremony is not enforced in this slice;
// remote claim verifies token validity/expiry via the broker client.
export function createClaimCommand(
	deps: ClaimCommandDeps = {},
): CommandModule<"claim"> {
	const presenter = deps.presenter ?? createCredentialPresenter();

	return {
		run: async ({ context, flags, args }) => {
			const env =
				// SAFETY: assertion required at this I/O or test boundary.
				deps.env ?? (context as { env?: NodeJS.ProcessEnv }).env ?? process.env;

			// The multi-step ownership ceremony (ADR-0151): a bundle can hold two
			// providers with two clocks, so it gets verbs of its own rather than
			// being collapsed into the single-shot account rebind below.
			const subcommand = args[0];
			if (
				subcommand !== "status" &&
				(deps.ownerAbsent === true || resolveAgentPrincipal(env) !== null)
			)
				return {
					ok: false,
					status: "refused",
					code: "HOBO_CLAIM_UNAUTHORIZED",
					message:
						"hobo claim: only the owner can claim a deployment, and this session is not run by the owner directly.",
					remediation: [
						"Ask the owner to run the command in a terminal that has no agent identity.",
					],
					data: { command: "claim" },
				};
			if (
				subcommand === "status" ||
				subcommand === "open" ||
				subcommand === "finalize"
			) {
				return runClaimCeremony({
					subcommand,
					args: args.slice(1),
					flags,
					context,
					deps,
				});
			}

			const accountRaw = args[0] ?? flags.to;
			const account =
				isJsonString(accountRaw) && accountRaw.length > 0 ? accountRaw : null;
			if (!account) {
				return {
					ok: false,
					status: "usage",
					code: "HOBO_CLAIM_NO_ACCOUNT",
					message:
						"hobo claim needs an account: `hobo claim <account>` (or `--to <account>`).",
					remediation: ["Pass the account to bind to, e.g. `hobo claim acme`."],
					data: { command: "claim" },
				};
			}

			const brokerUri = resolveBrokerUriFromFlags({
				broker: flags.broker,
				brokerUri: flags.brokerUri,
			});
			const tokenFile = flags.tokenFile ?? null;

			// Remote claim path
			if (brokerUri !== null || tokenFile !== null) {
				if (brokerUri === null) {
					return {
						ok: false,
						status: "usage",
						code: "HOBO_CLAIM_NO_BROKER",
						message:
							"hobo claim: remote claim requires --broker <uri> with --token-file <path|->.",
						remediation: [
							"Example: `hobo claim acme --broker https://public.example.com --token-file -`, then paste the claim token.",
							"Or omit both for local event-store claim after `hobo up`.",
						],
						data: { command: "claim" },
					};
				}
				if (tokenFile === null) {
					return {
						ok: false,
						status: "usage",
						code: "HOBO_CLAIM_NO_TOKEN",
						message:
							"hobo claim: remote claim requires --token-file <path|-> holding the claimToken from anonymous `hobo up`.",
						remediation: [
							"Copy claimToken from anonymous `hobo up --broker ... --anonymous` output.",
							`Example: \`hobo claim ${account} --broker ${brokerUri} --token-file -\`, then paste the claim token.`,
						],
						data: { command: "claim", brokerUri },
					};
				}

				const cwd = flags.cwd ?? context.cwd;
				const hoboHome =
					isJsonString(flags.home) && flags.home.length > 0
						? flags.home
						: defaultHoboHome(env);
				const savedToken = savedClaimTokenFile(hoboHome, tokenFile);
				let token: string;
				try {
					token = await (deps.readTokenFile ?? readClaimTokenFile)(
						savedToken === undefined
							? tokenFile
							: parseSecretSource("--token-file", savedToken),
						cwd,
					);
				} catch (error) {
					return {
						ok: false,
						status: "usage",
						code: "HOBO_CLAIM_TOKEN_UNREADABLE",
						message: `hobo claim: could not read the claim token from ${tokenFile === "-" ? "standard input" : tokenFile}: ${error instanceof Error ? error.message : String(error)}`,
						remediation: [
							savedToken === undefined
								? "Pass --token-file naming a file that holds the claimToken, or --token-file - and paste it."
								: "Set HOBO_HOME to the HoBo home of the session that deployed, then run the command again.",
						],
						data: { command: "claim", brokerUri },
					};
				}
				if (token.length === 0) {
					return {
						ok: false,
						status: "usage",
						code: "HOBO_CLAIM_NO_TOKEN",
						message: `hobo claim: ${tokenFile === "-" ? "standard input" : tokenFile} held no claim token.`,
						remediation: [
							"Copy claimToken from anonymous `hobo up --broker ... --anonymous` output.",
						],
						data: { command: "claim", brokerUri },
					};
				}

				try {
					const client =
						deps.createRemoteClient?.(brokerUri) ??
						createRemoteBrokerClient({
							brokerUri,
							...(deps.fetchImpl === undefined
								? undefined
								: { fetchImpl: deps.fetchImpl }),
							...(deps.discovery ? { discovery: deps.discovery } : undefined),
							...(deps.mockRemote ? { mock: deps.mockRemote } : undefined),
						});

					// Optional human credential for step-up metadata (never required for token claim).
					const credential = await presenter.presentAuthenticated({
						audience: brokerUri,
						hoboHome,
						env,
						requirePrincipal: false,
					});

					// HONEST SCOPE: WebAuthn/passkey step-up for high-privilege claim is
					// human-only and not enforced here; agents never hold passkeys.
					const result = await client.claim({
						claimToken: token,
						account,
						...(credential !== null ? { credential } : undefined),
					});

					await markAuthMdInfrastructureClaim(
						hoboHome,
						brokerUri,
						result.deploymentId,
					);
					await forgetClaimToken(savedToken);

					return {
						ok: true,
						status: result.alreadyClaimed ? "already_claimed" : "claimed",
						code: "HOBO_OK",
						message: result.alreadyClaimed
							? `hobo claim: deployment "${result.deploymentId}" is already bound to ${account}.`
							: `hobo claim: bound remote "${result.deploymentId}" to ${account} (${Object.keys(result.resources).length} resource(s) preserved at ${result.primaryUrl}).`,
						data: {
							command: "claim",
							mode: "remote",
							brokerUri,
							deploymentId: result.deploymentId,
							previousOwner: result.previousOwner,
							owner: result.owner,
							deploymentStatus: result.status,
							resources: result.resources,
							primaryUrl: result.primaryUrl,
							// URL preserved — no re-provision.
							urlPreserved: true,
						},
					};
				} catch (error) {
					if (error instanceof RemoteBrokerClientError) {
						return {
							ok: false,
							status: "remote_claim_failed",
							code: error.code,
							message: `hobo claim: ${error.message}`,
							remediation: [
								"Ensure the claim token is from a recent anonymous `hobo up` and has not expired.",
								"Request a new temporary deploy if the TTL elapsed.",
								"Local claim: run without --broker/--token-file against a local deployment.",
							],
							data: {
								command: "claim",
								mode: "remote",
								brokerUri,
								...error.data,
							},
						};
					}
					throw error;
				}
			}

			// Local path
			const { runtime } = deps;
			if (!runtime) {
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo claim has no Yard runtime wired — run it from the composed `hobo` binary.",
					data: { command: "claim" },
				};
			}

			const projectDir = context.projectDir ?? flags.cwd ?? context.cwd;
			const deploymentId = deploymentIdFor(projectDir);
			const stream = `deployment:${deploymentId}`;
			const snapshot = await deploymentViewProjection.rebuildFromZero(
				runtime.store,
				stream,
			);
			const row = deploymentViewProjection.get(snapshot, deploymentId);

			if (!row) {
				return {
					ok: false,
					status: "no_deployment",
					code: "HOBO_CLAIM_NO_DEPLOYMENT",
					message: `hobo claim: no deployment found for "${deploymentId}" — run \`hobo up\` first.`,
					data: { command: "claim", deploymentId },
				};
			}

			let claims: ClaimPlaneSnapshot;
			try {
				claims = await loadClaimState(
					runtime,
					deploymentId,
					deps.now?.() ?? Date.now(),
				);
			} catch (error) {
				return claimFailure("bind", error);
			}
			if (trialIsClosed(claims.state))
				return trialClosedRefusal("bind", claims);
			const { cleanup, trialEndsAt } = claimStatusView(claims.state);
			if (trialAwaitsOwner(claims.state)) {
				return {
					ok: false,
					status: "claim_failed",
					code: "CLAIM_NOT_VERIFIED",
					message: `hobo claim: "${deploymentId}" is a trial whose resources are not verified as yours yet. Binding an account would not keep them.${trialEndsAt === null ? "" : ` The trial ends at ${new Date(trialEndsAt).toISOString()}.`}`,
					remediation: [
						"Run `hobo claim status`, then `hobo claim open` and `hobo claim finalize` for each item before the trial ends.",
						"Finalize says when HoBo cannot verify a provider yet. Such a trial cannot be kept through HoBo; keep its data before it ends.",
					],
					data: { command: "claim", mode: "local", deploymentId },
				};
			}

			const previousOwner = row.owner;
			const newOwner: PrincipalRef = { kind: "user", id: account };

			const session = await loadSession(projectDir);
			const isOwner = (id: string | undefined) =>
				previousOwner !== undefined &&
				id !== undefined &&
				[previousOwner.id, `user:${previousOwner.id}`].includes(id);
			const ownerSignedIn = isOwner(session?.principal.id);
			const standing = await claimStanding(runtime.store, stream, session);

			const fenceToken = currentFenceToken(runtime.store, stream);
			const recordClaim = () =>
				runtime.store.append(
					stream,
					[
						deploymentClaimed({
							deploymentId,
							...(previousOwner !== undefined ? { previousOwner } : undefined),
							newOwner,
						}),
					],
					{
						expectedSeq: snapshot.seq,
						actor: standing.principal ?? newOwner,
						tenant: standing.tenant,
						...(fenceToken !== undefined ? { fenceToken } : undefined),
					},
				);

			if (
				previousOwner?.kind === newOwner.kind &&
				previousOwner?.id === account
			) {
				const unaccepted =
					standing.claimedBy !== undefined && !isOwner(standing.claimedBy);
				const accepted = unaccepted && ownerSignedIn;
				const acceptance = accepted
					? " You accepted it, so the account that claimed it for you can no longer change it."
					: unaccepted
						? ` ${account} has not accepted it yet: sign in as ${account} with \`hobo login\`, then run \`hobo claim ${account}\`.`
						: "";
				if (accepted) await recordClaim();
				return {
					ok: true,
					status: "already_claimed",
					code: "HOBO_OK",
					message: `hobo claim: deployment "${deploymentId}" is already bound to ${account}.${acceptance}`,
					data: {
						command: "claim",
						mode: "local",
						deploymentId,
						owner: newOwner,
					},
				};
			}

			if (
				previousOwner &&
				!unownedPrincipals.has(previousOwner.id) &&
				!ownerSignedIn &&
				!standing.correctable
			)
				return {
					ok: false,
					status: "denied",
					code: "HOBO_CLAIM_DENIED",
					message: "hobo claim: another account already owns this deployment.",
					remediation: [
						"Sign in to this project as the current owner with `hobo login`, then run `hobo claim` for the new account.",
						"To correct a claim you made while signed in, sign in as the same account. This works until the new owner signs in and accepts it by running `hobo claim` for their own account.",
					],
					data: { command: "claim" },
				};

			await recordClaim();
			const isSelf = [account, `user:${account}`].includes(
				standing.principal?.id ?? "",
			);

			// Re-fold to confirm the rebind preserved all provisioned state.
			const after = deploymentViewProjection.get(
				await deploymentViewProjection.rebuildFromZero(runtime.store, stream),
				deploymentId,
			);

			return {
				ok: true,
				status: "claimed",
				code: "HOBO_OK",
				message: `hobo claim: bound "${deploymentId}" to ${account} (${Object.keys(row.resources).length} resource(s) preserved).${standing.canCorrect && !isSelf ? ` You can correct this until ${account} signs in and runs \`hobo claim ${account}\` to accept it.` : ""}${cleanup.length === 0 ? "" : ` ${cleanup.length} trial resource(s) that nobody claimed are not kept. Run hobo claim status to see their cleanup.`}`,
				data: {
					command: "claim",
					mode: "local",
					deploymentId,
					previousOwner: previousOwner ?? null,
					owner: newOwner,
					// State is carried forward untouched by the rebind.
					deploymentStatus: after?.status ?? row.status,
					resources: after?.resources ?? row.resources,
					cleanup,
				},
			};
		},
	};
}

/** Test helper: claim command wired to a shared mock remote broker. */
export function createClaimCommandWithMock(options?: {
	readonly runtime?: YardRuntime;
	readonly mock?: MockRemoteBrokerState;
	readonly brokerUri?: string;
}) {
	const mock =
		options?.mock ??
		createMockRemoteBrokerState({
			brokerUri: options?.brokerUri ?? "https://public.example.com",
		});
	const discovery = createBrokerDiscoveryClient({
		fixed: new Map([
			[mock.discovery.issuer.replace(/\/+$/, ""), mock.discovery],
		]),
	});
	return {
		mock,
		command: createClaimCommand({
			...(options?.runtime !== undefined
				? { runtime: options.runtime }
				: undefined),
			mockRemote: mock,
			discovery,
		}),
	};
}
