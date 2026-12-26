import type { DurableEventStore } from "@hobo/core";
import { CueConstraintError } from "@hobo/core/cue";
import { isOptimisticConflict } from "@hobo/core/eventstore";
import type { ParsedRecoveryEvidence } from "../_generated/cue/hobo/parse.js";
import {
	type OrganizationMember,
	type OrganizationPermission,
	type Organizations,
	openOrganizations,
	type Workspace,
} from "../organizations/index.js";
import { ProjectError, unreadable } from "./errors.js";
import {
	applyFact,
	currentRecord,
	type DeletionStep,
	type ProjectFact,
	type ProjectRecord,
	type ProjectRecords,
	parseFact,
	projectStream,
	type RecordedDeletion,
	recordKey,
} from "./events.js";
import type { ProjectInventory } from "./inventory.js";

export type ProjectTeardown = Readonly<{
	status: "destroyed" | "needs-human";
	destroyed: readonly string[];
	reason?: string;
	missingEvidence?: readonly string[];
}>;

export interface ProjectDeployments {
	inspect(project: string): Promise<ProjectInventory>;
	teardown(
		project: string,
		evidence: readonly ParsedRecoveryEvidence[],
	): Promise<ProjectTeardown>;
}

export type ProjectDeletion =
	| RecordedDeletion
	| (DeletionStep & { readonly status: "interrupted" });

export type Project = Readonly<{
	id: string;
	name: string;
	description: string;
	protected: boolean;
	archived: boolean;
	workspace?: Pick<Workspace, "id" | "name">;
	deletion?: ProjectDeletion;
}>;

export type ProjectSettings = Pick<
	Project,
	"name" | "description" | "protected"
>;

export interface Projects {
	list(organization: string): Promise<readonly Project[]>;
	get(
		organization: string,
		project: string,
		permission?: OrganizationPermission,
	): Promise<Project>;
	inspect(organization: string, project: string): Promise<ProjectInventory>;
	create(
		organization: string,
		workspace: string,
		project: string,
		name: string,
	): Promise<void>;
	configure(
		organization: string,
		project: string,
		settings: ProjectSettings,
	): Promise<void>;
	archive(organization: string, project: string): Promise<void>;
	restore(organization: string, project: string): Promise<void>;
	remove(
		organization: string,
		project: string,
		evidence: readonly ParsedRecoveryEvidence[],
	): Promise<void>;
}

export interface ProjectHost {
	as(member: OrganizationMember): Projects;
	idle(): Promise<void>;
}

export interface ProjectHostOptions {
	readonly store: Pick<DurableEventStore, "append" | "read">;
	readonly newId: () => string;
	readonly deployments: (member: OrganizationMember) => ProjectDeployments;
	readonly report: (error: Error) => void;
}

const COMMIT_ATTEMPTS = 32;
const REASON_LIMIT = 500;

function reasonText(text: string): string {
	const line = text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").trim();
	return (
		[...line].slice(0, REASON_LIMIT).join("") ||
		"the teardown did not say what stopped it"
	);
}

export function openProjectHost({
	store,
	newId,
	deployments,
	report,
}: ProjectHostOptions): ProjectHost {
	const running = new Map<string, Promise<void>>();
	const turns = new Map<string, Promise<void>>();

	function inTurn<T>(tenant: string, work: () => Promise<T>): Promise<T> {
		const turn = (turns.get(tenant) ?? Promise.resolve()).then(work);
		turns.set(
			tenant,
			turn.then(
				() => {},
				() => {},
			),
		);
		return turn;
	}

	function as(member: OrganizationMember): Projects {
		const { tenant, principal } = member;
		const stream = projectStream(tenant);
		const target = deployments(member);
		const organizations: Organizations = openOrganizations({
			store,
			member,
			newId,
			mayAssignProject: async (project) =>
				(await target.inspect(project)).standing !== "other-holder",
		});
		const runKey = (organization: string, project: string) =>
			`${tenant}/${recordKey(organization, project)}`;

		async function read() {
			const records: ProjectRecords = new Map();
			let expectedSeq = 0;
			for await (const event of store.read(stream)) {
				if (event.tenant !== tenant || event.seq !== expectedSeq + 1)
					throw unreadable();
				try {
					applyFact(records, parseFact(event), event);
				} catch (error) {
					throw error instanceof CueConstraintError ? unreadable() : error;
				}
				expectedSeq = event.seq;
			}
			return { records, expectedSeq };
		}

		async function commit(
			decide: (records: ProjectRecords) => Promise<readonly ProjectFact[]>,
		): Promise<void> {
			for (let attempt = 1; ; attempt += 1) {
				const { records, expectedSeq } = await read();
				const facts = (await decide(records)).map(parseFact);
				if (facts.length === 0) return;
				try {
					await store.append(stream, facts, {
						expectedSeq,
						tenant,
						actor: { kind: "user", id: principal },
					});
					return;
				} catch (error) {
					if (!(error instanceof Error) || !isOptimisticConflict(error))
						throw error;
					if (attempt === COMMIT_ATTEMPTS)
						throw new ProjectError(
							"busy",
							"too many changes at once, so nothing was saved",
						);
				}
			}
		}

		async function locate(
			records: ProjectRecords,
			organization: string,
			project: string,
			permission: OrganizationPermission,
		) {
			const { workspaces } = await organizations.get(organization, permission);
			const workspace = workspaces.find(({ projects }) =>
				projects.includes(project),
			);
			const held = records.get(recordKey(organization, project));
			if (workspace === undefined && held?.deletion === undefined)
				throw new ProjectError("not-found", "project not found");
			return {
				workspace,
				record:
					workspace === undefined && held !== undefined
						? held
						: currentRecord(records, organization, project),
			};
		}

		function project(
			record: ProjectRecord,
			workspace: Workspace | undefined,
			active: ReadonlySet<string>,
		): Project {
			const key = runKey(record.organization, record.project);
			const { project: id, deletion, ...settings } = record;
			return {
				id,
				name: settings.name,
				description: settings.description,
				protected: settings.protected,
				archived: settings.archived,
				...(workspace && {
					workspace: { id: workspace.id, name: workspace.name },
				}),
				...(deletion && {
					deletion:
						deletion.status === "pending" &&
						!active.has(key) &&
						!running.has(key)
							? { ...deletion, status: "interrupted" as const }
							: deletion,
				}),
			};
		}

		function refuseRunning(organization: string, id: string): void {
			if (running.has(runKey(organization, id)))
				throw new ProjectError(
					"deletion-running",
					"this project is being deleted",
				);
		}

		const change = (
			organization: string,
			id: string,
			decide: (record: ProjectRecord) => readonly ProjectFact[],
		) =>
			inTurn(tenant, () =>
				commit(async (records) => {
					const { record, workspace } = await locate(
						records,
						organization,
						id,
						"configure",
					);
					if (workspace === undefined)
						throw new ProjectError("not-found", "project not found");
					refuseRunning(organization, id);
					return decide(record);
				}),
			);

		async function placement(organization: string, id: string) {
			const { workspaces } = await organizations.get(
				organization,
				"administer",
			);
			return workspaces.find(({ projects }) => projects.includes(id))?.id;
		}

		async function settle(
			organization: string,
			id: string,
			deletion: string,
			facts: readonly ProjectFact[],
		): Promise<void> {
			await commit(async (records) => {
				const held = records.get(recordKey(organization, id))?.deletion;
				return held?.id === deletion && held.status === "pending" ? facts : [];
			});
		}

		async function tearDown(
			organization: string,
			id: string,
			deletion: string,
			workspace: string | undefined,
			evidence: readonly ParsedRecoveryEvidence[],
		): Promise<ProjectTeardown> {
			const blocked = (reason: string): ProjectTeardown => ({
				status: "needs-human",
				destroyed: [],
				reason,
			});
			const pending = async () => {
				if ((await placement(organization, id)) !== workspace)
					throw new ProjectError(
						"not-found",
						"the project left its workspace during deletion",
					);
				const { records } = await read();
				const record = records.get(recordKey(organization, id));
				if (
					record?.deletion?.id !== deletion ||
					record.deletion.status !== "pending"
				)
					throw new ProjectError(
						"not-found",
						"the deletion is no longer pending",
					);
				if (record.protected)
					throw new ProjectError(
						"deletion-protected",
						"deletion protection is on for this project",
					);
				return record.deletion;
			};
			await pending();
			const { standing, resources } = await target.inspect(id);
			if (standing === "other-holder")
				return blocked("another account holds this project's deployment");
			const { tornDown } = await pending();
			if (standing === "held" && (!tornDown || resources.length > 0)) {
				if (workspace === undefined)
					return blocked(
						"the project left its workspace, so its resources were not touched",
					);
				const outcome = await target.teardown(id, evidence);
				if (outcome.status !== "destroyed") return outcome;
				const { destroyed } = outcome;
				await settle(organization, id, deletion, [
					{
						type: "project.TornDown",
						data: {
							organization,
							project: id,
							deletion,
							destroyed: [...destroyed],
						},
					},
				]);
				const after = await target.inspect(id);
				if (after.standing === "other-holder" || after.resources.length > 0)
					return blocked(
						"the teardown ended while resources were still recorded",
					);
				await pending();
			}
			if (workspace !== undefined)
				await organizations.unassignProject(
					organization,
					workspace,
					id,
					async () => {
						await pending();
					},
				);
			return { status: "destroyed", destroyed: [] };
		}

		async function finish(
			organization: string,
			id: string,
			deletion: string,
			workspace: string | undefined,
			evidence: readonly ParsedRecoveryEvidence[],
		): Promise<void> {
			const { status, destroyed, reason, missingEvidence } = await tearDown(
				organization,
				id,
				deletion,
				workspace,
				evidence,
			).catch(
				(error: Error): ProjectTeardown => ({
					status: "needs-human",
					destroyed: [],
					reason: error.message,
				}),
			);
			const subject = { organization, project: id, deletion };
			if (status === "destroyed")
				return settle(organization, id, deletion, [
					{ type: "project.Deleted", data: subject },
				]);
			const { resources } = await target
				.inspect(id)
				.catch((error: Error): ProjectInventory => {
					report(error);
					return { standing: "none", resources: [] };
				});
			await settle(organization, id, deletion, [
				{
					type: "project.DeletionFailed",
					data: {
						...subject,
						reason: reasonText(reason ?? ""),
						destroyed: [...destroyed],
						remaining: resources.map(({ name }) => name),
						missingEvidence: [...(missingEvidence ?? [])],
					},
				},
			]);
		}

		const reached = (id: string) =>
			target.inspect(id).catch((error: Error) => {
				report(error);
				throw new ProjectError(
					"deployment-unreachable",
					"the deployment's resources cannot be read now",
				);
			});

		return {
			async list(organization) {
				const active = new Set(running.keys());
				const { records } = await read();
				const { workspaces } = await organizations.get(organization);
				const placed = workspaces.flatMap((workspace) =>
					workspace.projects.map((id) =>
						project(
							currentRecord(records, organization, id),
							workspace,
							active,
						),
					),
				);
				const known = new Set(placed.map(({ id }) => id));
				const left = [...records.values()].filter(
					(record) =>
						record.organization === organization &&
						record.deletion !== undefined &&
						!known.has(record.project),
				);
				return [
					...placed,
					...left.map((record) => project(record, undefined, active)),
				];
			},
			async get(organization, id, permission = "read") {
				const active = new Set(running.keys());
				const { records } = await read();
				const { record, workspace } = await locate(
					records,
					organization,
					id,
					permission,
				);
				return project(record, workspace, active);
			},
			async inspect(organization, id) {
				const { records } = await read();
				await locate(records, organization, id, "read");
				return reached(id);
			},
			create: (organization, workspace, id, name) =>
				inTurn(tenant, async () => {
					await commit(async () => {
						const { workspaces } = await organizations.get(
							organization,
							"configure",
						);
						if (!workspaces.some((entry) => entry.id === workspace))
							throw new ProjectError("not-found", "workspace not found");
						if (workspaces.some(({ projects }) => projects.includes(id)))
							throw new ProjectError(
								"project-exists",
								"this organization already has a project with that ID",
							);
						refuseRunning(organization, id);
						if ((await reached(id)).standing === "other-holder")
							throw new ProjectError(
								"other-holder",
								"another account holds a deployment with that ID",
							);
						return [
							{
								type: "project.Created",
								data: { organization, project: id, name },
							},
						];
					});
					await organizations.assignProject(organization, workspace, id);
				}),
			configure: (organization, id, { name, ...settings }) =>
				change(organization, id, (record) => {
					if (record.archived)
						throw new ProjectError(
							"project-archived",
							"restore this project before you change it",
						);
					const subject = { organization, project: id };
					return [
						...(record.name === name
							? []
							: [
									{
										type: "project.Renamed",
										data: { ...subject, name },
									} as const,
								]),
						...(record.description === settings.description &&
						record.protected === settings.protected
							? []
							: [
									{
										type: "project.Configured",
										data: { ...subject, ...settings },
									} as const,
								]),
					];
				}),
			archive: (organization, id) =>
				change(organization, id, (record) => {
					return record.archived
						? []
						: [
								{
									type: "project.Archived",
									data: { organization, project: id },
								},
							];
				}),
			restore: (organization, id) =>
				change(organization, id, (record) => {
					return record.archived
						? [
								{
									type: "project.Restored",
									data: { organization, project: id },
								},
							]
						: [];
				}),
			remove: (organization, id, evidence) =>
				inTurn(tenant, async () => {
					const initial = await locate(
						(await read()).records,
						organization,
						id,
						"administer",
					);
					if (initial.record.deletion?.status === "deleted")
						throw new ProjectError("not-found", "project not found");
					const workspace = initial.workspace?.id;
					refuseRunning(organization, id);
					const key = runKey(organization, id);
					let release = () => {};
					running.set(
						key,
						new Promise((resolve) => {
							release = () => {
								running.delete(key);
								resolve();
							};
						}),
					);
					let deletion = newId();
					try {
						const { standing } = await reached(id);
						await commit(async (records) => {
							const { record, workspace: current } = await locate(
								records,
								organization,
								id,
								"administer",
							);
							if (
								record.deletion?.status === "deleted" ||
								record.incarnation !== initial.record.incarnation ||
								current?.id !== workspace
							)
								throw new ProjectError("not-found", "project not found");
							if (standing === "other-holder")
								throw new ProjectError(
									"other-holder",
									"another account holds this project's deployment",
								);
							if (record.protected)
								throw new ProjectError(
									"deletion-protected",
									"deletion protection is on for this project",
								);
							if (record.deletion?.status === "pending") {
								deletion = record.deletion.id;
								return [];
							}
							return [
								{
									type: "project.DeletionRequested",
									data: { organization, project: id, deletion },
								},
							];
						});
					} catch (error) {
						release();
						throw error;
					}
					void finish(organization, id, deletion, workspace, evidence)
						.catch(report)
						.finally(release);
				}),
		};
	}

	return {
		as,
		async idle() {
			await Promise.all(running.values());
		},
	};
}
