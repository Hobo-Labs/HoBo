import type { ClaimBundle } from "@hobo/claims";
import { readSecretSource, type SecretSource } from "@hobo/cli-shell";
import type { CommandModule, YardRuntime } from "@hobo/commands";
import { deploymentIdFor } from "@hobo/commands";
import { claimDeployment, deploymentViewProjection } from "@hobo/control-plane";
import { quoteShellString } from "@hobo/core/source-literals";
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
import { isJsonString } from "./json.js";
import { readContainerApproval } from "./local-container-plan.js";
import { hasRunningWorker, readLocalDeployment } from "./local-deployment.js";
import {
	forgetClaimToken,
	forgetExpiredClaimTokens,
	isSavedClaimToken,
	parseSavedClaimToken,
	readSavedClaimToken,
	sameBroker,
} from "./owner-claim-token.js";
import {
	claimLocalDeployment,
	type LocalClaimResult,
	mayClaimProject,
	mayClaimRecorded,
	otherTenantRemediation,
	projectScope,
	visibleDeployment,
	yardDeployStanding,
} from "./project-ownership.js";

async function mayMoveContainers(projectDir: string, hoboHome: string) {
	try {
		const running = await readLocalDeployment(projectDir);
		if (!running) return true;
		await readContainerApproval(projectDir, running.hoboHome || hoboHome);
		return true;
	} catch {
		return false;
	}
}

async function claimProject(
	store: YardRuntime["store"],
	projectDir: string,
	account: string,
	hoboHome: string,
): Promise<{ claim: LocalClaimResult; yardUnchanged: boolean }> {
	const local = await claimLocalDeployment(
		projectDir,
		account,
		await mayClaimRecorded(store, projectDir),
		() => mayMoveContainers(projectDir, hoboHome),
	);
	if (!("newOwner" in local) && local.status !== "no-deployment")
		return { claim: local, yardUnchanged: false };
	const yard = await claimDeployment(
		store,
		{ deploymentId: deploymentIdFor(projectDir), account },
		await projectScope(projectDir),
	);
	const yardChanged = yard.status === "claimed" || yard.status === "accepted";
	const localChanged =
		local.status === "claimed" || local.status === "accepted";
	return local.status === "no-deployment" || (yardChanged && !localChanged)
		? { claim: yard, yardUnchanged: false }
		: { claim: local, yardUnchanged: yard.status === "denied" };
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
				const saved = isSavedClaimToken(tokenFile);
				let token: string;
				let issuer: string | undefined;
				try {
					token = saved
						? await readSavedClaimToken(hoboHome, tokenFile)
						: await (deps.readTokenFile ?? readClaimTokenFile)(tokenFile, cwd);
					const record = parseSavedClaimToken(token);
					if (record) ({ claimToken: token, brokerUri: issuer } = record);
				} catch (error) {
					return {
						ok: false,
						status: "usage",
						code: "HOBO_CLAIM_TOKEN_UNREADABLE",
						message: `hobo claim: could not read the claim token from ${tokenFile === "-" ? "standard input" : tokenFile}: ${error instanceof Error ? error.message : String(error)}`,
						remediation: [
							saved
								? "Set HOBO_HOME to the HoBo home of the session that deployed, then run the command again."
								: "Pass --token-file naming a file that holds the claimToken, or --token-file - and paste it.",
						],
						data: { command: "claim", brokerUri },
					};
				}
				if (issuer !== undefined && !sameBroker(issuer, brokerUri))
					return {
						ok: false,
						status: "refused",
						code: "HOBO_CLAIM_BROKER_MISMATCH",
						message: `hobo claim: this claim token was issued by ${issuer}, not ${brokerUri}. It was not sent.`,
						remediation: [
							`To claim the deployment, run the command again with --broker ${quoteShellString(issuer)}.`,
							"Find out who changed the broker in the command you were given.",
						],
						data: { command: "claim", brokerUri },
					};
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
					await forgetClaimToken(hoboHome, token);
					await forgetExpiredClaimTokens(hoboHome, (deps.now ?? Date.now)());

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
			let cleanup: ReturnType<typeof claimStatusView>["cleanup"] = [];
			if (await mayClaimProject(runtime.store, projectDir)) {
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
				const view = claimStatusView(claims.state);
				const { trialEndsAt } = view;
				cleanup = view.cleanup;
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
			}

			const { events } = await visibleDeployment(runtime.store, projectDir);
			const row = deploymentViewProjection.get(
				deploymentViewProjection.fold(events),
				deploymentId,
			);
			const { claim, yardUnchanged } = await claimProject(
				runtime.store,
				projectDir,
				account,
				isJsonString(flags.home) && flags.home.length > 0
					? flags.home
					: defaultHoboHome(env),
			);
			switch (claim.status) {
				case "sign-in-required":
				case "different-account":
					return {
						ok: false,
						status: "denied",
						code: "HOBO_CLAIM_SIGN_IN_REQUIRED",
						message:
							claim.status === "sign-in-required"
								? "hobo claim: this deployment was started while signed out. Sign in to take it over."
								: "hobo claim: a deployment started while signed out can only go to the account you are signed in as.",
						remediation: [
							"Run `hobo login` in this project with HOBO_OIDC_ISSUER set, then `hobo claim <account>` with that account's name.",
						],
						data: { command: "claim" },
					};
				case "approval-required":
					return {
						ok: false,
						status: "denied",
						code: "HOBO_CLAIM_APPROVAL_REQUIRED",
						message:
							"hobo claim: your local container approval for this project is missing or no longer valid, and its containers may still be running.",
						remediation: [
							"Approve the project's local containers again, then repeat this command. Use the HoBo home that deployed it.",
						],
						data: { command: "claim" },
					};
				case "invalid-account":
					return {
						ok: false,
						status: "usage",
						code: "HOBO_CLAIM_INVALID_ACCOUNT",
						message: "hobo claim: that is not an account name.",
						remediation: [
							"Run `hobo claim <account>` with the name the account signs in with.",
						],
						data: { command: "claim" },
					};
				case "no-deployment":
					return {
						ok: false,
						status: "no_deployment",
						code: "HOBO_CLAIM_NO_DEPLOYMENT",
						message: `hobo claim: no deployment found for "${deploymentId}" — run \`hobo up\` first.`,
						...((await yardDeployStanding(runtime.store, projectDir)) ===
							"started-signed-out" && {
							remediation: [otherTenantRemediation],
						}),
						data: { command: "claim", deploymentId },
					};
				case "denied":
					return {
						ok: false,
						status: "denied",
						code: "HOBO_CLAIM_DENIED",
						message:
							"hobo claim: another account already owns this deployment.",
						remediation: [
							"Sign in to this project as the current owner with `hobo login`, then run `hobo claim` for the new account.",
							"To correct a claim you made while signed in, sign in as the same account. This works until the new owner signs in and accepts it by running `hobo claim` for their own account.",
						],
						data: { command: "claim" },
					};
				default:
					break;
			}

			const owner: PrincipalRef = { kind: claim.newOwner.kind, id: account };
			const accept = `sign in as ${account} with \`hobo login\`, then run \`hobo claim ${account}\``;
			if (
				claim.status === "already-owned" ||
				claim.status === "awaiting-acceptance"
			)
				return {
					ok: true,
					status: "already_claimed",
					code: "HOBO_OK",
					message: `hobo claim: deployment "${deploymentId}" is already ${claim.status === "awaiting-acceptance" ? `offered to ${account}, who has not accepted it yet: ${accept}` : `bound to ${account}`}.`,
					data: { command: "claim", mode: "local", deploymentId, owner },
				};

			const resources = row?.resources ?? {};
			return {
				ok: true,
				status: "claimed",
				code: "HOBO_OK",
				message:
					(claim.status === "accepted"
						? `hobo claim: "${deploymentId}" is yours. Only ${account} can deploy, inspect or stop it now.`
						: `hobo claim: "${deploymentId}" is offered to ${account}. Nothing changes until ${account} accepts it: ${accept}.${claim.correctable ? " You can correct this claim until then." : ""}`) +
					(yardUnchanged
						? " This covers the local deployment only. Another account owns the deployment with this name in your HoBo home, and that did not change."
						: "") +
					(cleanup.length === 0
						? ""
						: ` ${cleanup.length} trial resource(s) that nobody claimed are not kept. Run hobo claim status to see their cleanup.`),
				data: {
					command: "claim",
					mode: "local",
					deploymentId,
					previousOwner: claim.previousOwner,
					owner,
					deploymentStatus:
						row?.status ??
						((await hasRunningWorker(projectDir))
							? "deployed"
							: "not_deployed"),
					resources,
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
