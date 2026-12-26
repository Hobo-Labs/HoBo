import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	CliError,
	createFixtureSession,
	deploymentIdFor,
	loadSession,
	type YardRuntime,
} from "@hobo/commands";
import {
	ANONYMOUS_PRINCIPAL,
	claimDeployment,
	collectStream,
	type DeploymentAccessScope,
	type DeploymentClaimResult,
	foldDeploymentOwnership,
	holdDeployment,
	holdsDeployment,
	mayAccessDeployment,
	mayClaimDeployment,
	readAccessibleDeployment,
	samePrincipal,
} from "@hobo/control-plane";
import type { EventEnvelope } from "@hobo-labs/core";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import { isJsonObject, isJsonString } from "./json.js";

type Store = YardRuntime["store"];

export class LocalDeploymentOwnerError extends Error {
	constructor() {
		super("This local deployment belongs to a different principal");
	}
}

function localDeploymentEventsDir(projectDir: string): string {
	return join(resolve(projectDir), ".hobo", "local-deployment-events");
}

export function openLocalDeploymentEvents(projectDir: string) {
	return createRuntimeLocalEventStore({
		dataDir: localDeploymentEventsDir(projectDir),
	});
}

export async function projectScope(
	projectDir: string,
): Promise<DeploymentAccessScope> {
	const { tenant, principal, issuer } =
		(await loadSession(projectDir)) ?? createFixtureSession();
	return {
		tenant,
		actor: principal,
		...(issuer !== undefined && { identity: { issuer, tenant } }),
	};
}

export const otherTenantRemediation =
	"A deployment here was started while signed out, in a different tenant than your sign-in. Run `hobo login --logout` to inspect or stop it.";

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
	deploymentId = deploymentIdFor(projectDir),
): Promise<VisibleDeployment> {
	const scope = await projectScope(projectDir);
	const recorded = await collectStream(store, `deployment:${deploymentId}`);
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
	const { tenant, actor, identity }: DeploymentAccessScope = anonymous
		? { tenant: fixture.tenant, actor: fixture.principal }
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
	deploymentId = deploymentIdFor(projectDir),
): Promise<boolean> {
	const { tenant, actor, identity } = await projectScope(projectDir);
	const events = await collectStream(store, `deployment:${deploymentId}`);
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
			(await withLocalStore(projectDir, (local, id) =>
				mayClaimRecorded(local, projectDir, id),
			)))
	);
}

export function hasLocalDeploymentEvents(projectDir: string): boolean {
	return existsSync(localDeploymentEventsDir(projectDir));
}

export async function localDeploymentHidden(
	projectDir: string,
): Promise<boolean> {
	return (
		hasLocalDeploymentEvents(projectDir) &&
		(await withLocalStore(
			projectDir,
			async (store, id) =>
				(
					await visibleDeployment(store, projectDir, id)
				).hidden,
		))
	);
}

export async function holdLocalDeployment(
	projectDir: string,
	temporary = false,
): Promise<void> {
	const scope = await projectScope(projectDir);
	const held =
		temporary || samePrincipal(ANONYMOUS_PRINCIPAL, scope.actor)
			? !(await localDeploymentHidden(projectDir))
			: (await withLocalStore(projectDir, (store, id) =>
					holdDeployment(store, id, scope),
				)) === "held";
	if (!held) throw new LocalDeploymentOwnerError();
}

export async function claimLocalDeployment(
	projectDir: string,
	account: string,
	mayHold: boolean,
): Promise<DeploymentClaimResult> {
	if (!hasLocalDeploymentEvents(projectDir)) return { status: "no-deployment" };
	const scope = await projectScope(projectDir);
	return withLocalStore(projectDir, async (store, deploymentId) => {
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
