import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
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
	const { tenant, principal } =
		(await loadSession(projectDir)) ?? createFixtureSession();
	return { tenant, actor: principal };
}

export const otherTenantRemediation =
	"A deployment here was started while signed out, in a different tenant than your sign-in. Run `hobo login --logout` to inspect or stop it.";

const LOCAL_DEPLOYMENT_ID = "local";

export interface VisibleDeployment {
	readonly hidden: boolean;
	readonly events: readonly EventEnvelope[];
}

export async function visibleDeployment(
	store: Store,
	projectDir: string,
	deploymentId = deploymentIdFor(projectDir),
): Promise<VisibleDeployment> {
	const events = await readAccessibleDeployment(
		store,
		deploymentId,
		await projectScope(projectDir),
	);
	if (events.length > 0) return { hidden: false, events };
	const recorded = await collectStream(store, `deployment:${deploymentId}`);
	return { hidden: recorded.length > 0, events };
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
	const { tenant, actor } = anonymous
		? { tenant: fixture.tenant, actor: fixture.principal }
		: await projectScope(projectDir);
	const events = await collectStream(
		store,
		`deployment:${deploymentIdFor(projectDir)}`,
	);
	const ownership = foldDeploymentOwnership(events);
	if (
		events.every((event) => event.tenant === tenant) &&
		holdsDeployment(ownership, actor)
	)
		return "open";
	return samePrincipal(ownership.holder, ANONYMOUS_PRINCIPAL) &&
		ownership.pendingClaimBy === undefined
		? "started-signed-out"
		: "other-owner";
}

export async function mayClaimProject(
	store: Store,
	projectDir: string,
): Promise<boolean> {
	const { tenant, actor } = await projectScope(projectDir);
	const events = await collectStream(
		store,
		`deployment:${deploymentIdFor(projectDir)}`,
	);
	const ownership = foldDeploymentOwnership(events);
	return (
		events.every((event) => event.tenant === tenant) &&
		(mayClaimDeployment(ownership, actor) ||
			mayAccessDeployment(ownership, actor))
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
