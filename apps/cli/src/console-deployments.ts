import {
	createYardClient,
	hasHostingCustody,
	type YardClient,
	type YardRuntime,
	type YardSession,
} from "@hobo/commands";
import { CLOUD_EVENTS, collectStream } from "@hobo/control-plane";
import type { OrganizationMember } from "@hobo/control-plane/organizations";
import {
	type ProjectDeployments,
	type ProjectInventory,
	type ProjectTeardown,
	projectInventory,
} from "@hobo/control-plane/projects";
import type { EventEnvelope, EventStore, PrincipalRef } from "@hobo/core";

type Deployments = Pick<EventStore, "read">;

type Account = Readonly<{ issuer: string; actor: PrincipalRef }>;

function sessionOf({ issuer, actor }: Account, tenant: string) {
	const { kind, id } = actor;
	return {
		issuer,
		tenant,
		principal: { kind, id: id.includes(":") ? id : `user:${id}` },
		token: "",
		issuedAt: new Date().toISOString(),
	} satisfies YardSession;
}

const FINISH_IN_PROJECT =
	"this console cannot reach the provider that runs these resources. Run `hobo down` in the project, then continue the deletion here";
const NOTHING_LISTED =
	"this home's record does not list what the deployment runs. Open the console on the host that deploys this project. If an earlier `hobo up` never finished, run it again and then `hobo down`";

const DELIVERED_BY_CD =
	"HoBo CD delivers this project, and this console is not set up to reach it. Open the console on the host that delivers the project";

const BUDGETED =
	"this project uses budgeted hosting, and its shutdown is not recorded where this console can check it. Run `hobo down` in the project. The project cannot be deleted here, but you can archive it";

const MAY_RUN: readonly string[] = [
	CLOUD_EVENTS.DeploymentPlanned,
	CLOUD_EVENTS.DeploymentReopened,
	CLOUD_EVENTS.DeploymentClaimed,
	CLOUD_EVENTS.DeploymentHeld,
];
const REQUEST: readonly string[] = [
	CLOUD_EVENTS.DeploymentRequested,
	CLOUD_EVENTS.DeploymentPlanRejected,
];

function sinceTeardown(events: readonly EventEnvelope[]) {
	const types = events.map(({ type }) => type);
	const ended = types.lastIndexOf(CLOUD_EVENTS.DeploymentRolledBack);
	return { ended, since: types.slice(ended + 1) };
}

function deliveredByCd(events: readonly EventEnvelope[]): boolean {
	const { since } = sinceTeardown(events);
	return (
		since.includes(CLOUD_EVENTS.DeploymentHeld) ||
		(since.includes(CLOUD_EVENTS.DeploymentClaimed) &&
			!since.includes(CLOUD_EVENTS.DeploymentRequested))
	);
}

function nothingRuns(events: readonly EventEnvelope[]): boolean {
	const { ended, since } = sinceTeardown(events);
	if (since.some((type) => MAY_RUN.includes(type))) return false;
	const request = since.filter((type) => REQUEST.includes(type)).at(-1);
	return request === undefined
		? ended >= 0
		: request === CLOUD_EVENTS.DeploymentPlanRejected;
}

const SETTLED = /Provisioned$|Destroyed$/u;
const FAILURE = /Blocked$|Rejected$|Failed$|Unverified$/u;

function failureReason({
	result: { progress, missingRecoveryEvidence },
	receipt,
}: Awaited<ReturnType<YardClient["teardownRecorded"]>>): string {
	if (missingRecoveryEvidence)
		return "some resources hold data and have no recovery statement";
	const settled = progress
		.map(({ type }) => SETTLED.test(type))
		.lastIndexOf(true);
	const failure = progress
		.slice(settled + 1)
		.reverse()
		.find(({ type, detail }) => FAILURE.test(type) && detail !== undefined);
	return (
		failure?.detail ??
		(receipt?.refusal === undefined
			? "the teardown did not finish. Run `hobo down` in the project to see why"
			: `the delivery refused the teardown (${receipt.refusal})`)
	);
}

export function consoleDeployments({
	deployments,
	runtime,
	member,
	account,
	holds,
}: Readonly<{
	deployments: Deployments;
	runtime: YardRuntime | undefined;
	member: OrganizationMember;
	account: Account | undefined;
	holds: (project: string) => Promise<boolean>;
}>): ProjectDeployments {
	const { tenant, principal } = member;
	const session = account && sessionOf(account, tenant);

	async function inspect(project: string): Promise<ProjectInventory> {
		const recorded = await projectInventory(deployments, project, {
			tenant,
			actor: session?.principal ?? { kind: "user", id: principal },
			...(session && { identity: { issuer: session.issuer, tenant } }),
		});
		if (recorded.standing !== "held") return recorded;
		if (session === undefined || !(await holds(project)))
			return { standing: "other-holder", resources: [] };
		if (runtime === undefined) return recorded;
		const delivered = await createYardClient(runtime).deliveredResources({
			deploymentId: project,
			session,
		});
		const known = new Set(recorded.resources.map(({ name }) => name));
		return {
			...recorded,
			resources: [
				...recorded.resources,
				...delivered.filter(({ name }) => !known.has(name)),
			],
		};
	}

	return {
		inspect,
		async teardown(project, recoveryEvidence): Promise<ProjectTeardown> {
			const { standing, resources } = await inspect(project);
			if (standing !== "held" || session === undefined)
				return {
					status: "needs-human",
					destroyed: [],
					reason: "another account holds this project's deployment",
				};
			const events = await collectStream(deployments, `deployment:${project}`);
			if (hasHostingCustody(events))
				return { status: "needs-human", destroyed: [], reason: BUDGETED };
			if (
				resources.length === 0 &&
				(runtime === undefined ||
					(runtime.deployment.kind === "cloud" &&
						runtime.hostingBudgetRequired === true)) &&
				nothingRuns(events)
			)
				return { status: "destroyed", destroyed: [] };
			if (runtime?.deployment.kind === "cloud" && deliveredByCd(events))
				return {
					status: "needs-human",
					destroyed: [],
					reason: DELIVERED_BY_CD,
				};
			if (runtime === undefined)
				return {
					status: "needs-human",
					destroyed: [],
					reason: resources.length === 0 ? NOTHING_LISTED : FINISH_IN_PROJECT,
				};
			const torn = await createYardClient(runtime).teardownRecorded({
				deploymentId: project,
				session,
				recoveryEvidence,
			});
			const { status, destroyed, missingRecoveryEvidence } = torn.result;
			if (status === "destroyed") return { status, destroyed };
			return {
				status,
				destroyed,
				reason: failureReason(torn),
				...(missingRecoveryEvidence && {
					missingEvidence: missingRecoveryEvidence,
				}),
			};
		},
	};
}
