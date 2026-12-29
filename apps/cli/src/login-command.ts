import { resolve } from "node:path";
import {
	type CommandModule,
	type CommandResult,
	createFixtureSession,
	type LoginCommandDeps,
	type VerbRunInput,
	type YardSession,
} from "@hobo/commands";
import {
	ANONYMOUS_PRINCIPAL,
	ERASED_PRINCIPAL_PREFIX,
	isMachineAccount,
	samePrincipal,
} from "@hobo/control-plane";
import type { PrincipalRef } from "@hobo-labs/core";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { resolveBrokerUriFromFlags } from "./broker-target.js";
import { isJsonObject, isJsonString, type JsonValue } from "./json.js";
import { selectLoginProvider } from "./login-provider.js";

function isPrincipalKind(
	value: string | JsonValue | undefined,
): value is PrincipalRef["kind"] {
	switch (value) {
		case "user":
		case "agent":
		case "service":
		case "system":
			return true;
		default:
			return false;
	}
}

import { SettingParseError } from "@hobo/ci-cli";
import {
	HoboAlchemyAuthError,
	type HoboAlchemySessionCustody,
	type HoboOwnerSecretResolver,
	resumeHoboAlchemySession,
	revokeHoboAlchemySession,
	runHoboAlchemySetup,
} from "./alchemy-auth-bootstrap.js";
import {
	clearLoginProfile,
	type HoboAlchemyStorageKind,
	type HoboAlchemyVaultProvider,
	upsertLoginProfile,
} from "./hobo-profile.js";
import {
	DeviceGrantError,
	type DeviceGrantResult,
	type OidcIssuerConfig,
	resolveOidcIssuerConfig,
	runDeviceCodeGrant,
} from "./oidc-device-grant.js";
import {
	projectSessionPath,
	readSessionDocument,
	writeSessionDocument,
} from "./profile-files.js";
import {
	DEFAULT_RELAY,
	parseRelayOrigin,
	RelayLoginError,
	type RelayOwnerSession,
	type RelayOwnerSessions,
} from "./relay-owner-session.js";
import type { CaptureRelayWriter } from "./relay-writer-capture.js";

export type RelayLoginCommandDeps =
	| Readonly<{
			sessions: RelayOwnerSessions;
			openBrowser?: (url: string) => void;
			captureWriter?: CaptureRelayWriter;
	  }>
	| "owner-channel";

export interface HoboAlchemyAuthCommandDeps {
	readonly resolveOwnerSecret: HoboOwnerSecretResolver;
	readonly sessionCustody?: HoboAlchemySessionCustody;
}

export interface BrokerAwareLoginCommandDeps extends LoginCommandDeps {
	readonly env?: NodeJS.ProcessEnv;
	/**
	 * Injected fetch for the device-code grant. The composition root wires the
	 * platform fetch; this module never reaches for the global itself, so tests
	 * run the whole grant offline.
	 */
	readonly fetchImpl?: typeof fetch;
	/** Injected sleep seam (poll interval waits). Tests inject a fake; default is a real timer. */
	readonly sleep?: (ms: number) => Promise<void>;
	/** Injected clock (epoch ms). */
	readonly now?: () => number;
	readonly relay?: RelayLoginCommandDeps;
	readonly privateProgress?: (message: string) => void;
	readonly alchemyAuth?: (
		cwd: string,
	) => HoboAlchemyAuthCommandDeps | undefined;
}

type LoginOptions = NonNullable<
	VerbRunInput<"login">["flags"]["subcommandOptions"]
>;

const ALCHEMY_LOGIN_MODES = ["setup", "resume", "revoke"] as const;

type AlchemyLoginMode = (typeof ALCHEMY_LOGIN_MODES)[number];

function parseVaultProviderFlag(
	value: string | undefined,
): HoboAlchemyVaultProvider | undefined {
	if (value === undefined) return undefined;
	switch (value) {
		case "owner-store":
		case "infisical":
		case "doppler":
			return value;
		default:
			throw new HoboAlchemyAuthError(
				"HOBO_AUTH_INVALID_FLAG",
				`Invalid --vault-provider value "${value}" (expected owner-store, infisical, or doppler).`,
				["Pass --vault-provider owner-store | infisical | doppler."],
			);
	}
}

function parseStorageKindFlag(
	value: string | undefined,
): HoboAlchemyStorageKind | undefined {
	if (value === undefined) return undefined;
	switch (value) {
		case "sqlite-local":
		case "sqlite-shared":
		case "rivet-actor":
			return value;
		default:
			throw new HoboAlchemyAuthError(
				"HOBO_AUTH_INVALID_FLAG",
				`Invalid --storage value "${value}" (expected sqlite-local, sqlite-shared, or rivet-actor).`,
				["Pass --storage sqlite-local | sqlite-shared | rivet-actor."],
			);
	}
}

async function runAlchemyAuthLoginLane(
	deps: BrokerAwareLoginCommandDeps,
	options: LoginOptions,
	hoboHome: string,
	mode: AlchemyLoginMode,
	cwd: string,
): Promise<CommandResult> {
	const alchemyAuth = deps.alchemyAuth?.(cwd);
	if (alchemyAuth === undefined) {
		return {
			ok: false,
			status: "error",
			code: "HOBO_AUTH_OWNER_STORE_REQUIRED",
			message:
				"Alchemy auth onboarding and session reuse require an active owner secret store session (owner://HOBO_AUTH_SECRET).",
			remediation: [
				`Only HoBo MCP holds an owner store session, so a shell cannot run this. Call choose_secret_store there, then its login tool with --${mode}.`,
			],
			data: { command: "login", authMethod: `alchemy-${mode}` },
		};
	}

	const workspaceId = options.workspace;
	const sessionId = options.session;
	const boxId = options.box;
	const profileName = options["auth-profile"];
	const stage = options.stage;
	const issuerOrigin = options.issuer;
	const basePath = options["base-path"];
	const signingKeyLocator = options["signing-key-ref"];
	const fromCwd = (path: string | undefined) =>
		path === undefined ? undefined : resolve(cwd, path);
	const authDbPath = fromCwd(options["auth-db"]);
	const domainDbPath = fromCwd(options["domain-db"]);
	const ownerPrincipalId = options.principal;

	try {
		const vaultProvider = parseVaultProviderFlag(options["vault-provider"]);
		const storageKind = parseStorageKindFlag(options.storage);
		if (mode === "setup") {
			const ownerEmail = options.email ?? "owner@hobo.localhost";
			const ownerName = options.name;
			const setup = await runHoboAlchemySetup({
				hoboHome,
				resolveOwnerSecret: alchemyAuth.resolveOwnerSecret,
				...(alchemyAuth.sessionCustody !== undefined
					? { sessionCustody: alchemyAuth.sessionCustody }
					: undefined),
				ownerEmail,
				...(ownerName !== undefined ? { ownerName } : undefined),
				...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : undefined),
				...(workspaceId !== undefined ? { workspaceId } : undefined),
				...(sessionId !== undefined ? { sessionId } : undefined),
				...(profileName !== undefined ? { profileName } : undefined),
				...(stage !== undefined ? { stage } : undefined),
				...(vaultProvider !== undefined ? { vaultProvider } : undefined),
				...(issuerOrigin !== undefined ? { issuerOrigin } : undefined),
				...(basePath !== undefined ? { basePath } : undefined),
				...(signingKeyLocator !== undefined
					? { signingKeyLocator }
					: undefined),
				...(storageKind !== undefined ? { storageKind } : undefined),
				...(boxId !== undefined ? { boxId } : undefined),
				...(authDbPath !== undefined ? { authDbPath } : undefined),
				...(domainDbPath !== undefined ? { domainDbPath } : undefined),
				...(deps.now !== undefined ? { now: deps.now } : undefined),
			});
			const { previousSession } = setup;
			const previousNotice =
				previousSession?.kind === "unknown"
					? ` The previous session may still be live until it expires: ${previousSession.reason}.`
					: "";
			return {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message: `Alchemy auth onboarding complete (${setup.profile.workspaceId}, box=${setup.profile.boxId}); session ready for restarts and cross-box reuse.${previousNotice}${setup.keptStoreSnapshots.length > 0 ? ` Copies of the auth store from stopped migrations remain. They hold sessions and password hashes, so delete them once you no longer need them: ${setup.keptStoreSnapshots.join(", ")}` : ""}`,
				data: {
					command: "login",
					authMethod: "alchemy-setup",
					authProvider: setup.authProvider,
					workspaceId: setup.profile.workspaceId,
					workspacePhase: setup.workspacePhase,
					sessionId: setup.profile.sessionId,
					boxId: setup.profile.boxId,
					profilePath: setup.profilePath,
					signingKeyLocator: setup.profile.signingKeyLocator,
					signingKeyFingerprint: setup.profile.signingKeyFingerprint,
					sessionHandleDigest: setup.sessionHandleDigest,
					keptStoreSnapshots: setup.keptStoreSnapshots,
					...(previousSession !== undefined
						? { previousSession: previousSession.kind }
						: undefined),
					reusableAcrossBoxes: setup.reusableAcrossBoxes,
				},
			};
		}

		if (mode === "resume") {
			const resumed = await resumeHoboAlchemySession({
				hoboHome,
				resolveOwnerSecret: alchemyAuth.resolveOwnerSecret,
				...(alchemyAuth.sessionCustody !== undefined
					? { sessionCustody: alchemyAuth.sessionCustody }
					: undefined),
				...(boxId !== undefined ? { boxId } : undefined),
				authorizeNewBox: options["authorize-box"] === true,
				...(workspaceId !== undefined ? { workspaceId } : undefined),
				...(sessionId !== undefined ? { sessionId } : undefined),
				...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : undefined),
				...(profileName !== undefined ? { profileName } : undefined),
				...(stage !== undefined ? { stage } : undefined),
				...(vaultProvider !== undefined ? { vaultProvider } : undefined),
				...(issuerOrigin !== undefined ? { issuerOrigin } : undefined),
				...(basePath !== undefined ? { basePath } : undefined),
				...(signingKeyLocator !== undefined
					? { signingKeyLocator }
					: undefined),
				...(storageKind !== undefined ? { storageKind } : undefined),
				...(authDbPath !== undefined ? { authDbPath } : undefined),
				...(domainDbPath !== undefined ? { domainDbPath } : undefined),
				...(deps.now !== undefined ? { now: deps.now } : undefined),
			});
			return {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message: resumed.crossBox
					? `Resumed Better Auth session ${resumed.sessionId} on new box ${resumed.boxId}.`
					: `Resumed Better Auth session ${resumed.sessionId} on box ${resumed.boxId}.`,
				data: {
					command: "login",
					authMethod: "alchemy-resume",
					resumed: resumed.resumed,
					crossBox: resumed.crossBox,
					boxId: resumed.boxId,
					sessionId: resumed.sessionId,
					workspaceId: resumed.workspaceId,
					principalId: resumed.principalId,
					resumeCount: resumed.resumeCount,
					observedBoxes: [...resumed.observedBoxes],
					signingKeyFingerprint: resumed.signingKeyFingerprint,
					profilePath: resumed.profilePath,
				},
			};
		}

		const reason = options.reason;
		const revoked = await revokeHoboAlchemySession({
			hoboHome,
			resolveOwnerSecret: alchemyAuth.resolveOwnerSecret,
			...(alchemyAuth.sessionCustody !== undefined
				? { sessionCustody: alchemyAuth.sessionCustody }
				: undefined),
			...(reason !== undefined ? { reason } : undefined),
			...(stage !== undefined ? { stage } : undefined),
			...(sessionId !== undefined ? { sessionId } : undefined),
			...(workspaceId !== undefined ? { workspaceId } : undefined),
			...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : undefined),
			...(issuerOrigin !== undefined ? { issuerOrigin } : undefined),
			...(basePath !== undefined ? { basePath } : undefined),
			...(signingKeyLocator !== undefined ? { signingKeyLocator } : undefined),
			...(authDbPath !== undefined ? { authDbPath } : undefined),
			...(domainDbPath !== undefined ? { domainDbPath } : undefined),
		});
		const data = {
			command: "login",
			authMethod: "alchemy-revoke",
			revoked: revoked.revoked,
			revocation: revoked.outcome.kind,
			sessionId: revoked.sessionId,
			workspaceId: revoked.workspaceId,
			reason: revoked.reason,
		};
		if (revoked.outcome.kind === "unknown")
			return {
				ok: false,
				status: "error",
				code: "HOBO_AUTH_REVOCATION_UNCONFIRMED",
				message: `Better Auth did not confirm the sign-out of session ${revoked.sessionId} (${revoked.outcome.reason}); the session may still be live.`,
				remediation: [
					"Make sure HoBo holds this session's Better Auth cookie and Better Auth is reachable, then run hobo login --revoke again.",
				],
				data,
			};
		return {
			ok: true,
			status: "ok",
			code: "HOBO_OK",
			message: `Revoked Better Auth session ${revoked.sessionId} across all boxes: Better Auth confirmed the sign-out.`,
			data,
		};
	} catch (error) {
		if (error instanceof HoboAlchemyAuthError) {
			return {
				ok: false,
				status: "error",
				code: error.code,
				message: error.message,
				...(error.remediation.length > 0
					? { remediation: [...error.remediation] }
					: undefined),
				data: { command: "login", authMethod: `alchemy-${mode}` },
			};
		}
		throw error;
	}
}

type RelayLogin = Exclude<RelayLoginCommandDeps, "owner-channel">;

const RELAY_SIGN_IN = { command: "login", authMethod: "relay-device-code" };
const RELAY_SIGN_OUT = {
	command: "login",
	authMethod: "relay-sign-out-everywhere",
};

function relayRefusal(
	error: RelayLoginError,
	data: typeof RELAY_SIGN_IN,
): CommandResult {
	return {
		ok: false,
		status: "error",
		code: error.code,
		message: error.message,
		remediation: [...error.remediation],
		data,
	};
}

function relayOriginOf(
	text: string,
	usage: string,
	data: typeof RELAY_SIGN_IN,
):
	| { origin: ReturnType<typeof parseRelayOrigin> }
	| { refused: CommandResult } {
	try {
		return { origin: parseRelayOrigin(text) };
	} catch (error) {
		if (!(error instanceof SettingParseError)) throw error;
		return {
			refused: {
				ok: false,
				status: "error",
				code: "HOBO_RELAY_LOGIN_ORIGIN",
				message: error.message,
				remediation: [`Pass the relay's https origin: ${usage}`],
				data,
			},
		};
	}
}

function beginRelaySession(
	relay: RelayLogin,
	origin: ReturnType<typeof parseRelayOrigin>,
	emitProgress: (message: string) => void,
): Promise<RelayOwnerSession> {
	return relay.sessions.begin({
		origin,
		present: async (confirmation) => {
			emitProgress(
				`Open ${confirmation.verificationUri}, sign in as the owner of HoBo's GitHub App installation, and enter the code ${confirmation.userCode} (it expires in ${Math.max(1, Math.floor(confirmation.expiresInSeconds / 60))} minutes).`,
			);
			relay.openBrowser?.(confirmation.verificationUri);
		},
	});
}

async function runRelayLogin(
	relay: RelayLoginCommandDeps | undefined,
	text: string,
	emitProgress: (message: string) => void,
): Promise<CommandResult> {
	if (relay === undefined || relay === "owner-channel")
		return {
			ok: false,
			status: "error",
			code: "HOBO_RELAY_LOGIN_USE_MCP_TOOL",
			message:
				"Through HoBo MCP, sign in to the relay with the relay_login tool: it asks the owner for the address and shows the GitHub code privately, never in a tool result.",
			remediation: ["Call HoBo MCP's relay_login."],
			data: RELAY_SIGN_IN,
		};
	const parsed = relayOriginOf(
		text,
		"hobo login --relay https://relay.example",
		RELAY_SIGN_IN,
	);
	if ("refused" in parsed) return parsed.refused;
	try {
		await beginRelaySession(relay, parsed.origin, emitProgress);
		const state = relay.sessions.state();
		return {
			ok: true,
			status: "ok",
			code: "HOBO_OK",
			message:
				"Signed in to the HoBo CI relay for this process only: the session is kept in memory and ends when the process exits. Nothing was written to disk.",
			data: {
				...RELAY_SIGN_IN,
				session: "process-memory",
				...(state.status === "established"
					? { expiresInSeconds: state.expiresInSeconds }
					: undefined),
			},
		};
	} catch (error) {
		if (!(error instanceof RelayLoginError)) throw error;
		return relayRefusal(error, RELAY_SIGN_IN);
	}
}

async function runRelaySignOutEverywhere(
	relay: RelayLoginCommandDeps | undefined,
	text: string,
	emitProgress: (message: string) => void,
): Promise<CommandResult> {
	if (
		relay === undefined ||
		relay === "owner-channel" ||
		relay.captureWriter === undefined
	)
		return {
			ok: false,
			status: "error",
			code: "HOBO_RELAY_SIGN_OUT_USE_TERMINAL",
			message:
				"Signing out of a relay everywhere needs the owner at a terminal: HoBo opens its private form there for the hobo-secret-writer credential.",
			remediation: [
				"Ask the owner to run hobo login --relay https://relay.example --revoke in their own terminal, with their relay's address.",
			],
			data: RELAY_SIGN_OUT,
		};
	const parsed = relayOriginOf(
		text,
		"hobo login --relay https://relay.example --revoke",
		RELAY_SIGN_OUT,
	);
	if ("refused" in parsed) return parsed.refused;
	try {
		const session = await beginRelaySession(relay, parsed.origin, emitProgress);
		const captured = await relay.captureWriter({
			show: (url, what) => {
				emitProgress(
					`Enter the ${what} in HoBo's private form, in a browser on this machine (over SSH, forward the port first): ${url}`,
				);
				relay.openBrowser?.(url);
			},
		});
		try {
			if (captured.writer === undefined)
				return {
					ok: false,
					status: "error",
					code: "HOBO_RELAY_SIGN_OUT_FORM_CLOSED",
					message:
						"The private form closed before the owner finished it. Nothing was signed out.",
					remediation: ["Run the sign-out again and complete both forms."],
					data: RELAY_SIGN_OUT,
				};
			const epoch = await session.signOutEverywhere(captured.writer);
			return {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message: `Signed out of the HoBo CI relay everywhere: owner sessions, account credentials and MCP sign-ins started before ${new Date(epoch).toISOString()} are ended. Every running relay instance normally applies this within a minute; GitHub installation tokens already handed out last up to an hour. Sign in again where you need the relay.`,
				data: { ...RELAY_SIGN_OUT, sessionsIssuedBeforeMs: epoch },
			};
		} finally {
			await captured.close();
		}
	} catch (error) {
		if (!(error instanceof RelayLoginError)) throw error;
		return relayRefusal(error, RELAY_SIGN_OUT);
	} finally {
		relay.sessions.close();
	}
}

function publicBroker(uri: string | undefined) {
	if (!uri || !URL.canParse(uri)) return null;
	const url = new URL(uri);
	return url.username || url.password || url.search || url.hash ? null : uri;
}

function logout(
	deps: BrokerAwareLoginCommandDeps,
	input: VerbRunInput<"login">,
	home: string,
): CommandResult {
	const flags = input.flags;
	const invalid = Object.entries(flags).some(([key, value]) => {
		if (value === undefined || value === null || value === false) return false;
		if (key === "subcommandOptions")
			return !isJsonObject(value) || Object.keys(value).length > 0;
		return !["logout", "json", "home", "cwd", "quiet", "verbose"].includes(key);
	});
	if (
		flags.logout !== true ||
		input.args.length ||
		invalid ||
		(flags.home != null && (!isJsonString(flags.home) || !flags.home.trim())) ||
		deps.relay === "owner-channel"
	)
		return {
			ok: false,
			status: "error",
			code: "HOBO_USAGE",
			message:
				"Use hobo login --logout locally with only global flags and an optional --home.",
		};
	try {
		deps.relay?.sessions.close();
		const cleared = clearLoginProfile(
			home,
			input.context.projectDir ?? input.context.cwd,
		);
		return {
			ok: true,
			status: "ok",
			code: "HOBO_OK",
			message:
				"Signed out locally. Revoke the token at its issuer to end external access.",
			data: {
				command: "login",
				authMethod: "logout",
				profileSessionCleared: cleared,
			},
		};
	} catch {
		return {
			ok: false,
			status: "error",
			code: "HOBO_LOGOUT_FAILED",
			message:
				"Local sign-out was incomplete. Check ownership, permissions and session files. Revoke the token at its issuer.",
		};
	}
}

export function createBrokerAwareLoginCommand(
	deps: BrokerAwareLoginCommandDeps = {},
): CommandModule<"login"> {
	return {
		implemented: true,
		run: async (input): Promise<CommandResult> => {
			input = {
				...input,
				emitProgress: deps.privateProgress ?? input.emitProgress,
			};
			const env = deps.env ?? process.env;
			const hoboHomeFromFlags =
				isJsonString(input.flags.home) && input.flags.home.length > 0
					? input.flags.home
					: defaultHoboHome(env);
			if (
				(input.flags.logout !== undefined && input.flags.logout !== false) ||
				input.args.some(
					(arg) =>
						arg === "logout" ||
						arg === "--logout" ||
						arg.startsWith("--logout="),
				)
			)
				return logout(deps, input, hoboHomeFromFlags);
			const options: LoginOptions = input.flags.subcommandOptions ?? {};
			const modes = ALCHEMY_LOGIN_MODES.filter((mode) => options[mode]);
			const [mode] = modes;
			if (
				modes.length > 1 ||
				(mode === undefined && Object.keys(options).length > 0)
			)
				return {
					ok: false,
					status: "error",
					code: "HOBO_USAGE",
					message:
						"The workspace, box, storage and session options of hobo login apply to one of --setup, --resume or --revoke.",
					remediation: [
						"Run `hobo login --setup`, `hobo login --resume` or `hobo login --revoke` with those options.",
					],
				};
			if (
				input.args.length &&
				(isJsonString(input.flags.relay) || mode !== undefined)
			)
				return {
					ok: false,
					status: "error",
					code: "HOBO_LOGIN_PROVIDER_CONFLICT",
					message:
						"Choose either a named identity provider or a separate relay or setup operation.",
				};
			if (isJsonString(input.flags.relay)) {
				const { revoke, ...others } = options;
				if (Object.keys(others).length > 0)
					return {
						ok: false,
						status: "error",
						code: "HOBO_USAGE",
						message:
							"With --relay, hobo login takes only --revoke, which signs the owner out of that relay everywhere.",
						remediation: [
							"Run `hobo login --relay https://relay.example` to sign in, or add --revoke to sign out everywhere.",
						],
					};
				return (revoke ? runRelaySignOutEverywhere : runRelayLogin)(
					deps.relay,
					input.flags.relay,
					input.emitProgress,
				);
			}
			if (mode !== undefined)
				return runAlchemyAuthLoginLane(
					deps,
					options,
					hoboHomeFromFlags,
					mode,
					input.context.cwd,
				);
			const selection = selectLoginProvider(
				resolveOidcIssuerConfig(env),
				env.HOBO_OIDC_PROVIDER_CLIENTS,
				input.args,
			);
			if ("result" in selection) return selection.result;
			const { config: oidc, ...routing } = selection;

			let session: YardSession;
			let grant: DeviceGrantResult | null = null;
			if (oidc === null) {
				if (deps.relay !== undefined)
					return runRelayLogin(deps.relay, DEFAULT_RELAY, input.emitProgress);
				session =
					deps.session ??
					createFixtureSession({
						...(deps.tenant !== undefined
							? { tenant: deps.tenant }
							: undefined),
						...(deps.subject !== undefined
							? { subject: deps.subject }
							: undefined),
					});
			} else {
				const authenticated = await runConfiguredGrant(deps, oidc, input);
				if (!authenticated.ok) return authenticated.failure;
				grant = authenticated.grant;
				session = authenticated.session;
			}
			const hoboHome = hoboHomeFromFlags;
			const brokerUri = resolveBrokerUriFromFlags({
				broker: input.flags.broker,
				brokerUri: input.flags.brokerUri,
			});

			const { principal, tenant, token, issuedAt } = session;
			let profile: ReturnType<typeof upsertLoginProfile>;
			const sessionFile =
				deps.persist !== false
					? projectSessionPath(input.context.projectDir ?? input.context.cwd)
					: undefined;
			try {
				if (sessionFile) readSessionDocument(sessionFile);
				profile = upsertLoginProfile({
					hoboHome,
					principal,
					tenant,
					token,
					...(brokerUri !== null ? { brokerUri } : undefined),
				});
				if (sessionFile) writeSessionDocument(sessionFile, session);
			} catch {
				return {
					ok: false,
					status: "error",
					code: "HOBO_LOGIN_STORAGE_FAILED",
					message:
						"Could not save local sign-in. Check ownership and permissions for the HoBo home and project session.",
				};
			}
			const broker = publicBroker(profile.defaultBrokerUri);
			const message = `hobo login ok (${principal.id} @ ${tenant})`;
			return {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message:
					brokerUri !== null && broker !== null
						? `${message}; default broker ${broker}`
						: message,
				data: {
					principal,
					tenant,
					issuedAt,
					command: "login",
					profilePath: `${hoboHome}/profile.json`,
					...(sessionFile && !grant && { sessionFile }),
					defaultBrokerUri: broker,
					// Dual principal note: agent SVIDs are separate from human login.
					principalPlane: "identity",
					...(grant !== null
						? {
								authMethod: "device-code",
								...routing,
								issuer: oidc?.issuer,
								verificationUri: grant.verificationUri,
							}
						: { authMethod: "fixture" }),
				},
			};
		},
	};
}

type ConfiguredGrantOutcome =
	| {
			readonly ok: true;
			readonly grant: DeviceGrantResult;
			readonly session: YardSession;
	  }
	| { readonly ok: false; readonly failure: CommandResult };

async function runConfiguredGrant(
	deps: BrokerAwareLoginCommandDeps,
	oidc: OidcIssuerConfig,
	input: VerbRunInput<"login">,
): Promise<ConfiguredGrantOutcome> {
	const { fetchImpl } = deps;
	if (fetchImpl === undefined) {
		// Fail closed: an issuer was explicitly configured, so a missing network
		// seam is an error — never a silent fixture fallback.
		return {
			ok: false,
			failure: {
				ok: false,
				status: "error",
				code: "HOBO_OIDC_NO_FETCH",
				message: `${oidc.issuer} is configured as the OIDC issuer, but no fetch implementation was injected into the login command.`,
				remediation: [
					"Run login through the composed `hobo` binary (it wires the platform fetch), or inject fetchImpl into createBrokerAwareLoginCommand.",
				],
				data: { command: "login", issuer: oidc.issuer },
			},
		};
	}
	try {
		const grant = await runDeviceCodeGrant({
			config: oidc,
			fetchImpl,
			sleep:
				deps.sleep ??
				((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))),
			now: deps.now ?? (() => Date.now()),
			emitProgress: input.emitProgress,
		});
		return {
			ok: true,
			grant,
			session: sessionFromVerifiedGrant(
				grant,
				oidc.issuer,
				deps.now ?? (() => Date.now()),
			),
		};
	} catch (error) {
		if (error instanceof DeviceGrantError) {
			return {
				ok: false,
				failure: {
					ok: false,
					status: "error",
					code: error.code,
					message: error.message,
					remediation: error.remediation,
					data: { command: "login", issuer: oidc.issuer },
				},
			};
		}
		return {
			ok: false,
			failure: {
				ok: false,
				status: "error",
				code: "HOBO_OIDC_GRANT_FAILED",
				message: `Device-code grant failed unexpectedly: ${String(error)}`,
				remediation: [
					"Retry `hobo login`; unset HOBO_OIDC_ISSUER to use the offline fixture session instead.",
				],
				data: { command: "login", issuer: oidc.issuer },
			},
		};
	}
}

/** Map verified grant claims onto the Yard session shape the CLI persists. */
function sessionFromVerifiedGrant(
	grant: DeviceGrantResult,
	issuer: string,
	now: () => number,
): YardSession {
	const claims = grant.claims;
	const sub = isJsonString(claims.sub) ? claims.sub : "unknown";
	const parent = claims.parentPrincipal;
	const principal: PrincipalRef =
		isJsonObject(parent) &&
		isPrincipalKind(parent.kind) &&
		isJsonString(parent.id)
			? { kind: parent.kind, id: parent.id }
			: { kind: "user", id: sub.includes(":") ? sub : `user:${sub}` };
	if (
		isMachineAccount(principal) ||
		principal.id.startsWith(ERASED_PRINCIPAL_PREFIX) ||
		samePrincipal(principal, ANONYMOUS_PRINCIPAL)
	)
		throw new DeviceGrantError(
			"HOBO_OIDC_SUBJECT_RESERVED",
			"The issuer returned an account name that HoBo reserves.",
			["Sign in with an account whose subject HoBo does not reserve."],
		);
	const tenant =
		isJsonString(claims.tenant) && claims.tenant.length > 0
			? claims.tenant
			: "hobo-dev";
	return {
		issuer,
		tenant,
		principal,
		token: grant.token,
		issuedAt: new Date(now()).toISOString(),
	};
}
