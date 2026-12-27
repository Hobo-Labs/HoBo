import {
	accessSync,
	chmodSync,
	closeSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
	CliError,
	createFixtureSession,
	deploymentIdFor,
	loadSession,
	sessionScope,
	type YardRuntime,
	type YardSession,
} from "@hobo/commands";
import {
	ANONYMOUS_PRINCIPAL,
	claimDeployment,
	claimMachineDeployment,
	collectStream,
	type DeploymentAccessScope,
	type DeploymentClaimResult,
	foldDeploymentOwnership,
	holdDeployment,
	holdsDeployment,
	isMachineAccount,
	MACHINE_ACCOUNT_PREFIX,
	mayAccessDeployment,
	mayClaimDeployment,
	readAccessibleDeployment,
	samePrincipal,
} from "@hobo/control-plane";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	type EventEnvelope,
	isEventStoreOptimisticConflict,
	type PrincipalRef,
} from "@hobo-labs/core";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import { isJsonObject, isJsonString } from "./json.js";
import { projectSessionPath } from "./profile-files.js";
import { systemClock } from "./system-clock.js";

type Store = YardRuntime["store"];

export class LocalDeploymentOwnerError extends Error {
	constructor() {
		super("This local deployment belongs to a different principal");
	}
}

export class LocalDeploymentAccessDenied extends CliError {
	constructor() {
		super(
			"This account cannot open this project's local deployment. HoBo changed nothing.",
			1,
			"HOBO_LOCAL_DEPLOYMENT_ACCESS_DENIED",
			["Use the account that ran `hobo up` for this project."],
		);
	}
}

export function asDeployingAccount<Result>(use: () => Result): Result {
	try {
		return use();
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			(error.code === "EACCES" || error.code === "EPERM")
		)
			throw new LocalDeploymentAccessDenied();
		throw error;
	}
}

const EVENT_STORE_FILE = "eventstore.sqlite";

export function projectStateDirectory(projectDir: string): string {
	return join(resolve(projectDir), ".hobo");
}

function localDeploymentEventsDir(projectDir: string): string {
	return join(projectStateDirectory(projectDir), "local-deployment-events");
}

function requireDeployingAccount(projectDir: string): void {
	const { R_OK, W_OK, X_OK } = constants;
	const events = localDeploymentEventsDir(projectDir);
	asDeployingAccount(() => {
		for (const [path, mode] of [
			[projectStateDirectory(projectDir), R_OK | X_OK],
			[events, R_OK | W_OK | X_OK],
			[join(events, EVENT_STORE_FILE), R_OK | W_OK],
		] as const)
			if (lstatSync(path, { throwIfNoEntry: false })) accessSync(path, mode);
	});
}

function closeToOthers(path: string, mode: number): void {
	const found = statSync(path, { throwIfNoEntry: false });
	if (found && (found.mode & 0o077) !== 0) chmodSync(path, mode);
}

export function secureProjectState(projectDir: string): string {
	const directory = projectStateDirectory(projectDir);
	asDeployingAccount(() => {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		closeToOthers(directory, 0o700);
	});
	return directory;
}

export function openLocalDeploymentEvents(projectDir: string) {
	const events = localDeploymentEventsDir(projectDir);
	requireDeployingAccount(projectDir);
	secureProjectState(projectDir);
	asDeployingAccount(() => {
		mkdirSync(events, { recursive: true, mode: 0o700 });
		closeToOthers(events, 0o700);
		closeSync(openSync(join(events, EVENT_STORE_FILE), "a", 0o600));
		for (const file of readdirSync(events))
			closeToOthers(join(events, file), 0o600);
	});
	return createRuntimeLocalEventStore({
		dataDir: events,
		clock: systemClock,
	});
}

function isOfflineSession({ tenant, principal, token }: YardSession): boolean {
	const subject = principal.id.replace(/^user:/u, "");
	const offline = createFixtureSession({ tenant, subject });
	return (
		constantTimeEqual(token, offline.token) &&
		samePrincipal(principal, offline.principal)
	);
}

export async function projectScope(
	projectDir: string,
): Promise<DeploymentAccessScope> {
	requireDeployingAccount(projectDir);
	const saved = await loadSession(projectDir);
	const session = saved ?? createFixtureSession();
	if (
		(!saved &&
			lstatSync(projectSessionPath(projectDir), { throwIfNoEntry: false })) ||
		isMachineAccount(session.principal) ||
		(session.issuer === undefined && !isOfflineSession(session))
	)
		throw new CliError(
			"This project's saved sign-in is damaged or does not name its issuer.",
			1,
			"HOBO_PROJECT_SESSION_INVALID",
			[
				"Delete `.hobo/session.json` in this project, set HOBO_OIDC_ISSUER to your issuer and run `hobo login` again.",
			],
		);
	return sessionScope(session);
}

function isSignedOut({ actor, identity }: DeploymentAccessScope): boolean {
	return identity === undefined && samePrincipal(ANONYMOUS_PRINCIPAL, actor);
}

export async function projectSignedOut(projectDir: string): Promise<boolean> {
	return isSignedOut(await projectScope(projectDir));
}

export function operatingSystemAccount(): PrincipalRef | undefined {
	const uid = process.getuid?.();
	return uid === undefined
		? undefined
		: { kind: "user", id: `${MACHINE_ACCOUNT_PREFIX}uid:${uid}` };
}

type ScopeOf = (
	projectDir: string,
	events: readonly EventEnvelope[],
) => Promise<DeploymentAccessScope>;

export async function localScope(
	projectDir: string,
	events: readonly EventEnvelope[],
	approvedContainers = false,
): Promise<DeploymentAccessScope> {
	const scope = await projectScope(projectDir);
	const { holder, holderIdentity } = foldDeploymentOwnership(events);
	const tenant = events[0]?.tenant ?? scope.tenant;
	const account = operatingSystemAccount();
	if (
		account &&
		isSignedOut(scope) &&
		(holder ? isMachineAccount(holder) : approvedContainers)
	)
		return { tenant, actor: account };
	return holderIdentity ? { ...scope, tenant } : scope;
}

export const otherTenantRemediation =
	"A deployment here was started while signed out, in a different tenant than your sign-in. Run `hobo login --logout` to inspect or stop it.";

export const claimStartedHere =
	"Run `hobo claim <account>` with the account you signed in as to take it over.";
export const claimStartedHereRemediation = [
	claimStartedHere,
	"Or keep running it signed out: run `hobo login --logout`, unset HOBO_OIDC_ISSUER, and delete `.hobo/session.json` in the project if it is still there.",
];

const LOCAL_DEPLOYMENT_ID = "local";

function assertImportNamesResources(events: readonly EventEnvelope[]): void {
	if (
		events.some(
			({ type, data }) =>
				type === "resource.Adopted" &&
				!(isJsonObject(data) && isJsonString(data.resourceId)),
		)
	)
		throw new CliError(
			"This project's import record does not name its resources. Run `hobo import` again with HOBO_HOME set to a new folder.",
			1,
			"HOBO_IMPORT_INCOMPLETE",
			[
				"Set HOBO_HOME to a new folder, run `hobo import`, and keep that HOBO_HOME for later commands.",
			],
		);
}

export interface VisibleDeployment {
	readonly hidden: boolean;
	readonly events: readonly EventEnvelope[];
}

export async function visibleDeployment(
	store: Store,
	projectDir: string,
	deploymentId: string = deploymentIdFor(projectDir),
	scopeOf: ScopeOf = projectScope,
): Promise<VisibleDeployment> {
	const recorded = await collectStream(store, `deployment:${deploymentId}`);
	const scope = await scopeOf(projectDir, recorded);
	if (
		recorded.every((event) => event.tenant === scope.tenant) &&
		mayAccessDeployment(
			foldDeploymentOwnership(recorded),
			scope.actor,
			scope.identity,
		)
	)
		assertImportNamesResources(recorded);
	const events = await readAccessibleDeployment(store, deploymentId, scope);
	return { hidden: events.length === 0 && recorded.length > 0, events };
}

export async function withLocalStore<T>(
	projectDir: string,
	use: (store: Store, deploymentId: string) => Promise<T>,
): Promise<T> {
	const store = openLocalDeploymentEvents(projectDir);
	try {
		return await use(store, LOCAL_DEPLOYMENT_ID);
	} finally {
		store.close();
	}
}

export async function yardDeployStanding(
	store: Store,
	projectDir: string,
	anonymous = false,
): Promise<"open" | "other-owner" | "started-signed-out"> {
	const fixture = createFixtureSession();
	const { tenant, actor, identity } = anonymous
		? sessionScope(fixture)
		: await projectScope(projectDir);
	const events = await collectStream(
		store,
		`deployment:${deploymentIdFor(projectDir)}`,
	);
	const ownership = foldDeploymentOwnership(events);
	if (
		events.every((event) => event.tenant === tenant) &&
		holdsDeployment(ownership, actor, identity)
	) {
		assertImportNamesResources(events);
		return "open";
	}
	return samePrincipal(ownership.holder, ANONYMOUS_PRINCIPAL) &&
		ownership.pendingClaimBy === undefined
		? "started-signed-out"
		: "other-owner";
}

export async function mayClaimRecorded(
	store: Store,
	projectDir: string,
	deploymentId: string = deploymentIdFor(projectDir),
	scopeOf: ScopeOf = projectScope,
): Promise<boolean> {
	const events = await collectStream(store, `deployment:${deploymentId}`);
	const { tenant, actor, identity } = await scopeOf(projectDir, events);
	const ownership = foldDeploymentOwnership(events);
	const allowed =
		events.every((event) => event.tenant === tenant) &&
		(mayClaimDeployment(ownership, actor, identity) ||
			mayAccessDeployment(ownership, actor, identity));
	if (allowed) assertImportNamesResources(events);
	return allowed;
}

export async function mayClaimProject(
	store: Store,
	projectDir: string,
): Promise<boolean> {
	return (
		(await mayClaimRecorded(store, projectDir)) &&
		(!hasLocalDeploymentEvents(projectDir) ||
			(await localStarter(projectDir)) === "this-account" ||
			(await withLocalStore(projectDir, (local, id) =>
				mayClaimRecorded(local, projectDir, id, localScope),
			)))
	);
}

export function hasLocalDeploymentEvents(projectDir: string): boolean {
	requireDeployingAccount(projectDir);
	return existsSync(localDeploymentEventsDir(projectDir));
}

export async function localDeploymentHidden(
	projectDir: string,
): Promise<boolean> {
	await projectScope(projectDir);
	return (
		hasLocalDeploymentEvents(projectDir) &&
		(await withLocalStore(
			projectDir,
			async (store, id) =>
				(
					await visibleDeployment(store, projectDir, id, localScope)
				).hidden,
		))
	);
}

type LocalStarter = "this-account" | "another-account" | "not-recorded";

async function startedBy(
	store: Store,
	deploymentId: string,
): Promise<LocalStarter> {
	const { holder } = foldDeploymentOwnership(
		await collectStream(store, `deployment:${deploymentId}`),
	);
	if (!holder || !isMachineAccount(holder)) return "not-recorded";
	const account = operatingSystemAccount();
	return account && samePrincipal(holder, account)
		? "this-account"
		: "another-account";
}

export async function localStarter(projectDir: string): Promise<LocalStarter> {
	return hasLocalDeploymentEvents(projectDir)
		? withLocalStore(projectDir, startedBy)
		: "not-recorded";
}

export async function holdLocalDeployment(
	projectDir: string,
	temporary = false,
	approvedContainers = false,
): Promise<void> {
	if (await localDeploymentHidden(projectDir))
		throw new LocalDeploymentOwnerError();
	if (
		temporary ||
		(!approvedContainers && (await projectSignedOut(projectDir)))
	)
		return;
	const held = await withLocalStore(projectDir, async (store, id) => {
		const events = await collectStream(store, `deployment:${id}`);
		const scope = await localScope(projectDir, events, approvedContainers);
		return isSignedOut(scope) ? "held" : holdDeployment(store, id, scope);
	});
	if (held !== "held") throw new LocalDeploymentOwnerError();
}

export type LocalClaimResult =
	| DeploymentClaimResult
	| {
			readonly status:
				| "sign-in-required"
				| "different-account"
				| "approval-required";
	  };

async function claimFromThisAccount(
	store: Store,
	deploymentId: string,
	machine: PrincipalRef,
	account: string,
	{ actor, identity }: DeploymentAccessScope,
	ownsApproval: () => Promise<boolean>,
): Promise<LocalClaimResult> {
	if (!identity) return { status: "sign-in-required" };
	if (!samePrincipal(actor, { kind: "user", id: account }))
		return { status: "different-account" };
	if (!(await ownsApproval())) return { status: "approval-required" };
	const claim = () =>
		claimMachineDeployment(
			store,
			{ deploymentId, machine },
			{ actor, identity },
		);
	try {
		return await claim();
	} catch (error) {
		if (!(error instanceof Error && isEventStoreOptimisticConflict(error)))
			throw error;
		return claim();
	}
}

export async function claimLocalDeployment(
	projectDir: string,
	account: string,
	mayHold: boolean,
	ownsApproval: () => Promise<boolean>,
): Promise<LocalClaimResult> {
	if (!hasLocalDeploymentEvents(projectDir)) return { status: "no-deployment" };
	return withLocalStore(projectDir, async (store, deploymentId) => {
		const machine = operatingSystemAccount();
		const starter = await startedBy(store, deploymentId);
		if (starter === "another-account") return { status: "denied" };
		if (starter === "this-account" && machine)
			return claimFromThisAccount(
				store,
				deploymentId,
				machine,
				account,
				await projectScope(projectDir),
				ownsApproval,
			);
		const scope = await localScope(
			projectDir,
			await collectStream(store, `deployment:${deploymentId}`),
		);
		const claim = () =>
			claimDeployment(store, { deploymentId, account }, scope);
		const result = await claim();
		if (result.status !== "no-deployment") return result;
		if (!mayHold) return { status: "denied" };
		return (await holdDeployment(store, deploymentId, scope)) === "held"
			? claim()
			: result;
	});
}
