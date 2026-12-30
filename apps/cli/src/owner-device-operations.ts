import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { execFile } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { Writable } from "node:stream";
import { isDeepStrictEqual, promisify } from "node:util";
import {
	applyEgressToProcess,
	isOwnerStoreSetting,
	machineRunner,
	OwnerSelectionChangedError,
	scopeForOwnerProject,
	whichOnPath,
} from "@hobo/ci-cli";
import { capabilityForTool, scopeAuthorizesCapability } from "@hobo/mcp";
import { ownerForFamily } from "./cli.js";
import { isJsonObject, isJsonString } from "./json.js";

import { composeHoboMcp } from "./mcp-serve.js";
import { localOperatorAuth } from "./mcp-stdio.js";
import {
	CHOOSE_SECRET_STORE_TOOL,
	type ClientRequest,
	STORE_CHOICE_SCHEMA,
	storeFieldsSchema,
} from "./mcp-store-choice.js";
import { checkOwnerAppAccess } from "./owner-app-access.js";
import { type AppChecks, recoverOwnerApp } from "./owner-app-recovery.js";
import { diagnoseOwnerApp, lookupOwnerApp } from "./owner-app-verify.js";
import {
	type ApprovedKey,
	reviewNewReader,
	type SuppliedKey,
} from "./owner-bitwarden-bootstrap.js";
import {
	deliverPaired,
	preflightRelay,
	type Status,
} from "./owner-device-delivery.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	ownerFailure,
	readOwnerSession,
} from "./owner-device-failure.js";
import { type DeviceOptions, withOwnerDevice } from "./owner-device-host.js";
import { recoverStore } from "./owner-device-recovery.js";
import {
	type DeviceStorePolicy,
	hasDeviceStore,
	readOwnerLocator,
} from "./owner-device-store.js";
import { privateDirectory } from "./owner-grant.js";
import {
	type RecoveryReader,
	receiptDelivery,
} from "./owner-receipt-fallback.js";
import { qualifyOwnerRelay } from "./owner-relay-mcp.js";
import {
	ownerRelayTarget,
	recoverRelaySettings,
} from "./owner-relay-settings.js";
import { ownerChannelSignIn } from "./owner-store-session.js";
import { recoverOwnerVercel } from "./owner-vercel-recovery.js";
import { ownerWriteGuard } from "./owner-write-guard.js";
import { checkoutHeadOf } from "./vercel-prebuilt.js";

export type { DeviceNotice } from "./owner-device-host.js";

export async function verifyCheckout(cwd: string, revision: string) {
	const git = async (args: string[]) =>
		(
			await promisify(execFile)("git", args, {
				cwd,
				encoding: "utf8",
				timeout: 30000,
			})
		).stdout.trim();
	if (
		(await git(["rev-parse", "--show-prefix"])) !== "apps/relay/" ||
		(await checkoutHeadOf(cwd)) !== revision ||
		(await git([
			"status",
			"--porcelain",
			"--untracked-files=normal",
			"--ignore-submodules=none",
		]))
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CHECKOUT_CHANGED");
}

type Family = "ci";
type Invocation = { cwd: string; family: Family };
const relayChecks = {
	target: ownerRelayTarget,
	lookup: lookupOwnerApp,
	verify: diagnoseOwnerApp,
	access: checkOwnerAppAccess,
};
type PairedServer = ReturnType<typeof composeHoboMcp>;
type Report = (status: Status, code?: string) => void;
function authorizeOwner(
	server: PairedServer,
	scope: Invocation,
	request: ClientRequest,
) {
	const auth = localOperatorAuth();
	if (
		!scopeAuthorizesCapability(
			auth.scope,
			capabilityForTool(CHOOSE_SECRET_STORE_TOOL),
		) ||
		server.server.authorizeTool(scope.family, auth)
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	server.session.support = {
		formElicitation: true,
		urlElicitation: false,
		apps: false,
	};
	server.session.privateRequest = request;

	return auth;
}
async function choosePairedStore(
	server: PairedServer,
	scope: Invocation,
	request: ClientRequest,
	signal: AbortSignal,
	report: Report,
	mode: "interactive" | "reviewed" = "interactive",
) {
	const result = await recoverStore(
		request,
		signal,
		async (prompt) => {
			server.session.privateRequest = prompt;
			try {
				return await server.session.storeChoice?.callTool(
					CHOOSE_SECRET_STORE_TOOL,
					{ ...scope, reselect: true },
					{ formElicitation: true, apps: false },
					prompt,
				);
			} finally {
				server.session.privateRequest = request;
			}
		},
		mode,
	);
	checkOwnerSignal(signal);
	if (
		result?.structuredContent?.status !== "established" ||
		!server.sessions.status(scope.cwd, scope.family).established
	) {
		const detail = result?.structuredContent;
		if (detail?.status === "receipt-missing") {
			const failure = new OwnerDeviceFailure(
				"HOBO_OWNER_STORE_RECEIPT_MISSING",
			);
			report("refused", failure.code);
			throw failure;
		}
		const known = [
			"HOBO_CI_BITWARDEN_NEEDS_API_KEY",
			"HOBO_CI_BITWARDEN_API_KEY_REJECTED",
			"HOBO_CI_BITWARDEN_API",
			"HOBO_CI_BITWARDEN_ACCOUNT",
			"HOBO_CI_BITWARDEN_ORGANIZATION",
			"HOBO_CI_BITWARDEN_OWNERSHIP_UNPROVEN",
			"HOBO_CI_BITWARDEN_NOT_APPROVED",
			"HOBO_OWNER_STORE_UNAVAILABLE",
			"HOBO_OWNER_SESSION_CHANGED",
		].find((code) => code === detail?.code);
		report(
			"refused",
			known ??
				(detail?.status === "invalid"
					? "HOBO_STORE_INVALID"
					: detail?.status === "write-guard-unavailable"
						? "HOBO_STORE_GUARD"
						: "HOBO_OWNER_SIGN_IN"),
		);
		throw new OwnerDeviceFailure("HOBO_OWNER_SIGN_IN");
	}
}

async function requireEmptyReader(
	host: PairedServer,
	cwd: string,
	signal: AbortSignal,
) {
	checkOwnerSignal(signal);
	if (!host.bitwardenRelay)
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	const locator = await readOwnerSession(() => readOwnerLocator(cwd), signal);
	if (
		Object.keys(locator).some(isOwnerStoreSetting) ||
		(await readOwnerSession(() => hasDeviceStore(cwd), signal)) ||
		host.sessions.status(cwd, "ci").established
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
}

export function readerSelection(cwd: string) {
	const guard = ownerWriteGuard(scopeForOwnerProject("ci", cwd), cwd);
	const { generation } = guard.currentSelection();
	const snapshot = guard.currentPreparationSnapshot(generation);
	return async (host: PairedServer, signal: AbortSignal) => {
		const unchanged = () => {
			checkOwnerSignal(signal);
			const actual = guard.currentPreparationSnapshot(generation);
			if (
				actual.operationRevision !== snapshot.operationRevision ||
				actual.settingsRevision !== snapshot.settingsRevision
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
		};
		unchanged();
		let restored: boolean;
		try {
			restored = await host.resumePairedStore(signal);
		} catch (error) {
			if (!(error instanceof OwnerSelectionChangedError)) throw error;
			unchanged();
			restored = await host.resumePairedStore(signal);
		}
		unchanged();
		return restored;
	};
}

export function bitwardenSetup(
	cwd: string,
	output: Writable,
	key: ApprovedKey,
) {
	const setup: PairedServer = composeHoboMcp({
		projectDir: cwd,
		output,
		remote: true,
		ephemeralOwner: true,
		ownerSignIn: async (input) => {
			if (input.cwd !== cwd || input.family !== "ci")
				throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
			const owner = ownerForFamily(setup.owner, "ci", cwd);
			const settings = owner?.storeSettings;
			if (!owner || !settings)
				throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
			key.seed(await settings.read(), input.vault, () =>
				settings.assertCurrent?.(),
			);
			return ownerChannelSignIn({
				owner,
				env: {},
				deps: {
					runCommand: machineRunner(),
					which: (bin) => whichOnPath(bin),
				},
			})(input);
		},
	});
	return setup;
}

export async function openReviewedBitwarden(
	server: PairedServer,
	cwd: string,
	request: ClientRequest,
	signal: AbortSignal,
	report: Report,
	settings: { BWS_SERVER: string; BITWARDEN_SERVER_URL?: string },
) {
	const scope: Invocation = { cwd, family: "ci" };
	const reviewed: ClientRequest = async (method, params) => {
		checkOwnerSignal(signal);
		const schema = params.requestedSchema;
		const fields = isJsonObject(schema) ? schema.properties : undefined;
		if (
			isJsonObject(fields) &&
			("store" in fields ||
				"BWS_SERVER" in fields ||
				"BITWARDEN_SERVER_URL" in fields)
		) {
			if (method === "elicitation/create" && params.mode === "form") {
				if (isDeepStrictEqual(schema, STORE_CHOICE_SCHEMA))
					return { action: "accept", content: { store: "bitwarden" } };
				if (isDeepStrictEqual(schema, storeFieldsSchema("bitwarden")))
					return { action: "accept", content: { ...settings } };
			}
			throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
		}
		return request(method, params);
	};
	authorizeOwner(server, scope, reviewed);
	await choosePairedStore(server, scope, reviewed, signal, report, "reviewed");
	if (server.sessions.status(cwd, "ci").store !== "Bitwarden")
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
}

export async function connectPairedReader(
	host: PairedServer,
	cwd: string,
	request: ClientRequest,
	signal: AbortSignal,
	check: () => Promise<void>,
	report: Report,
	account?: SuppliedKey,
) {
	await requireEmptyReader(host, cwd, signal);
	await check();
	checkOwnerSignal(signal);
	const key = await (account
		? account.review(request, signal, true)
		: reviewNewReader(request, signal));
	const output = new Writable({
		write(_part, _enc, done) {
			done();
		},
	});
	let setup: PairedServer | undefined;
	let resume: ReturnType<typeof readerSelection>;
	try {
		await requireEmptyReader(host, cwd, signal);
		setup = bitwardenSetup(cwd, output, key);
		await openReviewedBitwarden(
			setup,
			cwd,
			request,
			signal,
			report,
			key.settings,
		);
		await check();
		await requireEmptyReader(host, cwd, signal);
		resume = readerSelection(cwd);
		await setup.rememberPairedStore();
	} finally {
		key.clear();
		await setup?.close();
		output.destroy();
	}
	checkOwnerSignal(signal);
	await check();
	checkOwnerSignal(signal);
	if (
		!(await resume(host, signal)) ||
		host.sessions.status(cwd, "ci").store !== "Bitwarden" ||
		!host.sessions.vercelSetup?.(cwd) ||
		!host.sessions.entries(cwd, "ci").pinBitwardenDeployment
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
	checkOwnerSignal(signal);
}

export async function runPairedOperations(
	server: ReturnType<typeof composeHoboMcp>,
	scope: Invocation,
	request: ClientRequest,
	signal: AbortSignal,
	revision: string,
	report: (status: Status, code?: string) => void,
	check: () => Promise<void>,
	storePolicy?: DeviceStorePolicy,
	checks: AppChecks & {
		target: typeof ownerRelayTarget;
		fetch?: typeof fetch;
	} = relayChecks,
) {
	if (!/^[0-9a-f]{40}$/.test(revision))
		throw new OwnerDeviceFailure("HOBO_OWNER_REVISION_INVALID");
	const auth = authorizeOwner(server, scope, request);
	checkOwnerSignal(signal);
	const automatic = storePolicy === undefined;
	if (automatic) {
		storePolicy =
			server.sessions.status(scope.cwd, scope.family).established ||
			(await readOwnerSession(() => hasDeviceStore(scope.cwd), signal))
				? "reuse-only"
				: "ephemeral";
	}
	const offerRetention = automatic && storePolicy === "ephemeral";
	const approved = {
		type: "boolean",
		title: "Deploy preview and then production if preview qualifies",
		description:
			"HoBo asks before saving missing credentials in Bitwarden. After promotion it uses the relay account to verify MCP status and event reads.",
	};
	const rememberStore = {
		type: "boolean",
		title: "Remember this project’s store sign-in on this host",
		description:
			"Use only on a private, trusted host. Access lasts until you forget it or the provider expires or revokes it.",
	};
	const rotateGithub = {
		type: "string",
		title: "GitHub App credentials",
		default: "reuse",
		oneOf: [
			{
				const: "reuse",
				title: "Reuse verified entries and repair missing ones",
			},
			{
				const: "HOBO_CI_GITHUB_APP_PRIVATE_KEY",
				title: "Replace the signing key",
			},
			{ const: "HOBO_CI_WEBHOOK_SECRET", title: "Replace the webhook secret" },
			{
				const: "HOBO_CI_GITHUB_APP_CLIENT_SECRET",
				title: "Replace the OAuth client secret",
			},
			{ const: "all", title: "Replace all three secrets" },
		],
	};
	const properties = offerRetention
		? { approved, rememberStore, rotateGithub }
		: { approved, rotateGithub };
	const consent = await request("elicitation/create", {
		mode: "form",
		message:
			storePolicy === "remember"
				? "Review the relay targets and revision. Continuing allows HoBo to remember this project’s store sign-in on this host until you forget it or the provider revokes it."
				: storePolicy === "reuse-only"
					? "Review the relay targets and revision. HoBo will only use the existing store connection."
					: "Review the relay targets and revision above.",
		requestedSchema: {
			type: "object",
			properties,
			required: ["approved"],
		},
	});
	checkOwnerSignal(signal);
	if (
		!isJsonObject(consent) ||
		consent.action !== "accept" ||
		!isJsonObject(consent.content) ||
		consent.content.approved !== true
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CONSENT_DECLINED");
	if (offerRetention && consent.content.rememberStore === true)
		storePolicy = "remember";
	if (
		storePolicy !== "ephemeral" &&
		!server.sessions.status(scope.cwd, scope.family).established
	) {
		let reusable = false;
		try {
			const present = await readOwnerSession(
				() => hasDeviceStore(scope.cwd),
				signal,
			);
			if (present) reusable = await server.resumePairedStore(signal);
			checkOwnerSignal(signal);
			if (!reusable && (present || storePolicy === "reuse-only"))
				throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
		} catch (error) {
			const failure = ownerFailure(
				error instanceof Error ? error : undefined,
				"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
			);
			report("refused", failure.code);
			throw failure;
		}
	}
	if (!server.sessions.status(scope.cwd, scope.family).established) {
		if (storePolicy === "reuse-only") {
			report("refused", "HOBO_OWNER_REUSE_UNAVAILABLE");
			throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
		}
		await choosePairedStore(server, scope, request, signal, report);
	}
	checkOwnerSignal(signal);
	if (storePolicy === "remember") {
		try {
			await server.rememberPairedStore();
		} catch (error) {
			const failure = ownerFailure(
				error instanceof Error ? error : undefined,
				"HOBO_OWNER_PERSISTENCE_FAILED",
			);
			report("refused", failure.code);
			throw failure;
		}
	}
	checkOwnerSignal(signal);
	report("connected");
	let connected = () =>
		server.sessions.status(scope.cwd, scope.family).established;
	let confirm: (() => Promise<void>) | undefined;
	if (server.sessions.status(scope.cwd, scope.family).store === "Bitwarden") {
		let rotation = isJsonString(consent.content.rotateGithub)
			? consent.content.rotateGithub
			: undefined;
		const setup = server.sessions.relaySetup?.(scope.cwd);
		const session = server.sessions.entries(scope.cwd, scope.family).sessionId;
		const selected = session?.();
		if (!setup || !selected || !session)
			throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
		connected = () => session() === selected;
		for (;;) {
			let verifyingVercel = false;
			checkOwnerSignal(signal);
			try {
				await check();
				const target = await checks.target(scope.cwd);
				verifyingVercel = true;
				const vercel = server.sessions.vercelSetup?.(scope.cwd);
				if (vercel)
					await recoverOwnerVercel(
						vercel,
						target.project,
						request,
						signal,
						check,
					);
				verifyingVercel = false;
				const verified = await recoverOwnerApp(
					setup,
					request,
					signal,
					target,
					checks,
					rotation,
				);
				rotation = undefined;
				const accountId = await recoverRelaySettings(
					setup,
					request,
					signal,
					target.origin,
					verified.installationId,
				);
				for (const [name, value] of verified.entries) {
					checkOwnerSignal(signal);
					if ((await setup.read(name, signal)) !== value)
						throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
				}
				confirm = () =>
					qualifyOwnerRelay(
						{
							setup,
							origin: target.origin,
							accountId,
							installationId: verified.installationId,
							current: connected,
							check,
							revision,
							signal,
							fetch: checks.fetch ?? globalThis.fetch,
						},
						request,
						report,
					);
				break;
			} catch (error) {
				checkOwnerSignal(signal);
				if (
					error instanceof OwnerDeviceFailure &&
					error.code === "HOBO_OWNER_CANCELLED"
				)
					throw error;
				const failure = ownerFailure(
					error instanceof Error ? error : undefined,
					"HOBO_OWNER_PREFLIGHT_FAILED",
				);
				if (failure.code === "HOBO_OWNER_STORE_RECEIPT_MISSING") {
					report("refused", failure.code);
					throw failure;
				}
				report("paused", "HOBO_OWNER_PREFLIGHT_FAILED");
				const retry = await request("elicitation/create", {
					mode: "form",
					message: verifyingVercel
						? "HoBo could not verify the connected store and Vercel project. Check project access and connectivity. Continue to recheck without starting a deployment."
						: "Check the approved checkout, saved GitHub App credentials and relay settings in Bitwarden. Continue to read the store again. No deployment has started.",
					requestedSchema: { type: "object", properties: {} },
				});
				if (!isJsonObject(retry) || retry.action !== "accept")
					throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
			}
		}
	}
	const outcomes = await deliverPaired(
		request,
		signal,
		report,
		check,
		connected,
		relaySender(server, scope, auth, signal, revision),
	);
	try {
		await confirm?.();
	} catch (error) {
		report("refused", "HOBO_OWNER_MCP_UNVERIFIED");
		throw error;
	}
	return outcomes;
}

function relaySender(
	server: PairedServer,
	scope: Invocation,
	auth: ReturnType<typeof localOperatorAuth>,
	signal: AbortSignal,
	revision: string,
) {
	return (target: "preview" | "production") =>
		server.server.callTool(
			scope.family,
			{
				cwd: scope.cwd,
				args: [
					"deploy",
					"--ref",
					"main",
					"--sha",
					revision,
					"--target",
					target,
					"--provision",
					"--wait",
				],
			},
			auth,
			{ signal },
		);
}

type OwnerDeviceOptions = Omit<DeviceOptions, "scope"> & {
	cwd: string;
	revision: string;
	storePolicy?: DeviceStorePolicy;
	recoveryReader?: RecoveryReader;
	report?: (status: Status, code?: string) => void;
};

export function runOwnerDevice(options: OwnerDeviceOptions) {
	return runDevice(options);
}

export type HostedPairing = Omit<
	OwnerDeviceOptions,
	"cwd" | "storePolicy" | "recoveryReader"
> & {
	bitwardenKey?: SuppliedKey;
};

export async function runIndependentOwnerDevice(
	host: PairedServer,
	projectDir: string,
	options: Omit<HostedPairing, "bitwardenKey">,
	reader: RecoveryReader,
	state: string,
) {
	const signal = options.signal ?? new AbortController().signal;
	if (
		"bitwardenKey" in options ||
		reader.providers.projectDir !== projectDir ||
		reader.binding.environment !== "production"
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	const guard = ownerWriteGuard(
		scopeForOwnerProject("ci", projectDir),
		projectDir,
	);
	const { generation } = await readOwnerSession(
		() => guard.currentSelection(),
		signal,
	);
	const requireFresh = async () => {
		await requireEmptyReader(host, projectDir, signal);
		await readOwnerSession(() => {
			privateDirectory(state, 0o700);
			const selected = guard.currentSelection();
			if (selected.generation !== generation || selected.requiresChoice)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
			const snapshot = guard.currentPreparationSnapshot(generation);
			if (
				snapshot.operationRevision !== 0 ||
				snapshot.settingsRevision !== 0 ||
				readdirSync(state).length !== 0
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
		}, signal);
	};
	await requireFresh();
	const checkFresh = async () => {
		try {
			await requireFresh();
		} catch {
			checkOwnerSignal(signal);
			throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
		}
	};
	return runDevice(
		{ ...options, cwd: projectDir, storePolicy: "reuse-only", signal },
		{ reader, checkFresh },
	);
}

export async function runHostedOwnerDevice(
	host: ReturnType<typeof composeHoboMcp>,
	projectDir: string,
	options: HostedPairing,
	connect = false,
) {
	const { bitwardenKey, ...device } = options;
	try {
		if (bitwardenKey && !connect)
			throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
		const status = host.sessions.status(projectDir, "ci");
		if (
			!host.bitwardenRelay ||
			(!connect && (!status.established || status.store !== "Bitwarden"))
		)
			throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
		if (connect)
			await requireEmptyReader(
				host,
				projectDir,
				options.signal ?? new AbortController().signal,
			);
		return await runDevice(
			{ ...device, cwd: projectDir, storePolicy: "reuse-only" },
			{ host, connect, bitwardenKey },
		);
	} finally {
		bitwardenKey?.clear();
	}
}

async function runDevice(
	options: OwnerDeviceOptions,
	mode?:
		| {
				host: PairedServer;
				connect: boolean;
				bitwardenKey: SuppliedKey | undefined;
		  }
		| { reader: RecoveryReader; checkFresh: () => Promise<void> },
) {
	const hosted = mode && "host" in mode ? mode : undefined;
	const host = hosted?.host;
	const fresh = mode && "reader" in mode ? mode : undefined;
	const signal = options.signal ?? new AbortController().signal;
	checkOwnerSignal(signal);
	let policy = options.storePolicy;
	let fallback = fresh?.reader;
	let cwd: string;
	try {
		cwd = realpathSync(options.cwd);
	} catch {
		throw new OwnerDeviceFailure("HOBO_OWNER_CHECKOUT_CHANGED");
	}
	const revision = options.revision;
	if (
		options.storePolicy !== undefined &&
		!["ephemeral", "remember", "reuse-only"].includes(options.storePolicy)
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_POLICY_INVALID");
	if (!mode && options.storePolicy !== "ephemeral") {
		let available = false;
		try {
			available = await readOwnerSession(() => hasDeviceStore(cwd), signal);
			if (available) policy = "reuse-only";
		} catch (error) {
			const failure = ownerFailure(
				error instanceof Error ? error : undefined,
				"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
			);
			if (
				failure.code !== "HOBO_OWNER_STORE_RECEIPT_MISSING" ||
				!options.recoveryReader
			) {
				options.report?.("refused", failure.code);
				throw failure;
			}
			fallback = options.recoveryReader;
			if (
				fallback.providers.projectDir !== cwd ||
				fallback.binding.environment !== "production"
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
		}
		if (options.recoveryReader && !fallback)
			throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
		if (!fallback && options.storePolicy === "reuse-only" && !available) {
			options.report?.("refused", "HOBO_OWNER_REUSE_UNAVAILABLE");
			throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
		}
	}
	if (!/^[0-9a-f]{40}$/.test(revision))
		throw new OwnerDeviceFailure("HOBO_OWNER_REVISION_INVALID");
	if (mode && cwd !== options.cwd)
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	const check = async () => {
		if ((host || fallback) && realpathSync(cwd) !== cwd)
			throw new OwnerDeviceFailure("HOBO_OWNER_CHECKOUT_CHANGED");
		await verifyCheckout(cwd, revision);
		await fresh?.checkFresh();
	};
	try {
		await check();
		checkOwnerSignal(signal);
		await preflightRelay(cwd, revision);
		await fresh?.checkFresh();
		checkOwnerSignal(signal);
	} catch (error) {
		throw ownerFailure(
			error instanceof Error ? error : undefined,
			"HOBO_OWNER_PREFLIGHT_FAILED",
		);
	}
	const scope = [
		"HoBo CI relay · Vercel preview → production",
		cwd,
		`main @ ${revision}`,
		fresh
			? "Independent Bitwarden reader · no local enrollment"
			: fallback
				? "Independent Bitwarden reader · original store change stays on hold"
				: "Prebuilt deployment with provisioning and readiness checks",
	].join("\n");
	applyEgressToProcess(process.env);
	return withOwnerDevice(
		{ ...options, scope },
		async (request, signal, progress) => {
			const output = new Writable({
				write(_chunk, _encoding, done) {
					done();
				},
			});
			const mcp =
				host ??
				composeHoboMcp({
					output,
					projectDir: cwd,
					remote: true,
					ephemeralOwner: true,
				});
			try {
				let confirmed = false;
				const report: Report = (status, code) => {
					if (status === "completed" && code === "HOBO_CI_MCP_READY_STATELESS")
						confirmed = true;
					progress(`HoBo · ${status}${code ? ` · ${code}` : ""}`);
					options.report?.(status, code);
				};
				if (host && hosted?.connect)
					await connectPairedReader(
						host,
						cwd,
						request,
						signal,
						check,
						report,
						hosted.bitwardenKey,
					);
				const outcomes = fallback
					? await receiptDelivery(
							fallback,
							revision,
							request,
							signal,
							report,
							check,
							relaySender(
								mcp,
								{ cwd, family: "ci" },
								authorizeOwner(mcp, { cwd, family: "ci" }, request),
								signal,
								revision,
							),
							fresh?.checkFresh,
						)
					: await runPairedOperations(
							mcp,
							{ cwd, family: "ci" },
							request,
							signal,
							revision,
							report,
							check,
							policy,
						);
				const verification = confirmed
					? "HoBo verified MCP status, event access and cursor resume."
					: "Authenticated MCP access is unverified.";
				await request("elicitation/create", {
					mode: "form",
					finished: true,
					message: fresh
						? `Preview and production passed their deployment checks through independent connections. This host remains unenrolled. ${verification}`
						: fallback
							? `Preview and production passed their deployment checks through independent connections. The original store change remains on hold. ${verification}`
							: confirmed
								? "Production is live. HoBo verified MCP status, event access and cursor resume. Your store remains connected until the session ends."
								: "Preview and production passed their deployment checks. Authenticated MCP access is unverified. Your store remains connected until the session ends.",
					requestedSchema: { type: "object", properties: {} },
				});
				return outcomes;
			} finally {
				if (!host) await mcp.close();
				output.destroy();
			}
		},
	);
}
