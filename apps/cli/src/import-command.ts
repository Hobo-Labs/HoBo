import { createHash } from "node:crypto";
import type { CommandModule, CommandResult, YardRuntime } from "@hobo/commands";
import {
	deploymentIdFor,
	folderName,
	folderNamedDeployment,
	loadProjectManifest,
	PROJECT_FILE,
	readProjectId,
	saveProjectId,
} from "@hobo/commands";
import {
	deploymentImported,
	deploymentViewProjection,
} from "@hobo/control-plane";
import type { EventInput, PrincipalRef } from "@hobo-labs/core";
import { PULUMI_STATE_PASSPHRASE_MISSING } from "@hobo-labs/platform-sdk/provisioning/pulumi";
import { canonicalManifestHash } from "@hobo-labs/sdk";
import {
	cloneAsJson,
	isJsonObject,
	type JsonObject,
	type JsonValue,
} from "./json.js";
import {
	deployEnvironment,
	type EstateResourceState,
	readPulumiEstate,
	selectPulumiEstateAdapter,
} from "./platform/compose.js";
import { projectScope, visibleDeployment } from "./project-ownership.js";
import type { PulumiAutomationAdapter } from "./pulumi-iac-provider.js";
import { deploymentOwnerMark } from "./resolver-iac-provider.js";

export interface ImportCommandDeps {
	readonly runtime?: YardRuntime;
	readonly env?: Record<string, string | undefined>;
	readonly adapter?: PulumiAutomationAdapter;
}

export const IMPORT_ACTOR: PrincipalRef = { kind: "user", id: "user:importer" };

export const RESOURCE_ADOPTED_EVENT = "resource.Adopted";

// domain-view: one adopted-manifest resource entry produced by estate
// discovery — the adopt-in-place record for a resource that already exists in
// the IaC state backend but is not (or not fully) declared in the Bindle.
export interface AdoptedResourceEntry {
	readonly type: string;
	readonly externalId: string;
	readonly adopted: true;
	readonly outputs: JsonObject;
}

function stableJson(value: JsonValue | undefined): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableJson(item)).join(",")}]`;
	}
	if (value && isJsonObject(value)) {
		return `{${Object.entries(value)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
			.map(([key, member]) => `${JSON.stringify(key)}:${stableJson(member)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

function isEngineUnavailable(error: Error): error is Error & { code: string } {
	return (
		error instanceof Error && error.name === "PulumiEngineUnavailableError"
	);
}

function identified(
	projectDir: string,
	tenant: string,
	resources: readonly string[],
): CommandResult {
	const deploymentId = saveProjectId(projectDir);
	const ownerMark = deploymentOwnerMark(tenant, deploymentId);
	return {
		ok: true,
		status: "identified",
		code: "HOBO_OK",
		message: `hobo import: this project is now ${deploymentId}. Its resources (${resources.join(", ")}) still carry the owner mark of the folder name, and HoBo changed none of them.`,
		remediation: [
			`Commit ${PROJECT_FILE}.`,
			`Set the owner mark of each existing provider resource to ${ownerMark}: the hobo:owner tag, the hobo-owner label, or HOBO_OWNER on a Vercel project. Until then \`hobo up\` refuses to touch it.`,
			"For a resource whose provider keeps no marks, list its name in HOBO_IMPORT_RESOURCES for the next `hobo up`.",
			"A resource HoBo named itself (hobo-…) gets a new name with the new id: remove the old one after the next `hobo up`.",
		],
		data: { command: "import", deploymentId, ownerMark, resources },
	};
}

function folderNamedEstate(projectDir: string): CommandResult {
	const name = folderName(projectDir);
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_IMPORT_FOLDER_NAMED_ESTATE",
		message: `hobo import: the IaC state holds stacks named after the folder "${name}", and HoBo cannot rename a stack. Deploying under a project id would create a second copy. Nothing was changed.`,
		remediation: [
			"If those stacks are this project's, destroy them with the pulumi CLI, then run `hobo import` again.",
			"If they belong to another project with the same folder name, rename this folder and run the command again.",
		],
		data: { command: "import", recordedAs: name },
	};
}

export function createImportCommand(
	deps: ImportCommandDeps = {},
): CommandModule<"import"> {
	return {
		run: async ({ context, flags, emitProgress }) => {
			const { runtime } = deps;
			if (!runtime) {
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo import has no Yard runtime wired — run it from the composed `hobo` binary.",
					data: { command: "import" },
				};
			}

			const env = deployEnvironment(deps.env);
			const projectDir = context.projectDir ?? flags.cwd ?? context.cwd;
			const known = deploymentIdFor(projectDir);
			const { hidden, events: recorded } = await visibleDeployment(
				runtime.store,
				projectDir,
			);
			if (hidden)
				return {
					ok: false,
					status: "denied",
					code: "HOBO_IMPORT_DENIED",
					message:
						"hobo import: this project's deployment belongs to a different account.",
					remediation: ["Sign in as its owner with `hobo login`."],
					data: { command: "import" },
				};
			const snapshot = deploymentViewProjection.fold(recorded);
			const existing = deploymentViewProjection.get(snapshot, known);
			if (existing && Object.keys(existing.resources).length > 0) {
				return {
					ok: true,
					status: "already_managed",
					code: "HOBO_OK",
					message: `hobo import: "${known}" is already managed by HoBo (${existing.status}).`,
					data: {
						command: "import",
						deploymentId: known,
						deploymentStatus: existing.status,
					},
				};
			}

			const scope = await projectScope(projectDir);
			const { tenant } = scope;
			const { resources: handed, refusal } = await folderNamedDeployment(
				runtime.store,
				projectDir,
				scope,
				"import",
			);
			if (refusal) return refusal;

			const adapter = selectPulumiEstateAdapter({
				store: runtime.store,
				env,
				...(deps.adapter !== undefined ? { adapter: deps.adapter } : undefined),
			});
			let discovered: readonly EstateResourceState[] = [];
			if (adapter !== undefined) {
				try {
					discovered = readPulumiEstate(adapter, known);
					if (
						readProjectId(projectDir) === undefined &&
						readPulumiEstate(adapter, folderName(projectDir)).length > 0
					)
						return folderNamedEstate(projectDir);
				} catch (error) {
					if (error instanceof Error && isEngineUnavailable(error)) {
						return {
							ok: false,
							status: "backend_unavailable",
							code: "HOBO_PULUMI_UNAVAILABLE",
							message: `hobo import: the live Pulumi backend is unavailable — ${error.message}`,
							remediation:
								error.code === PULUMI_STATE_PASSPHRASE_MISSING
									? [
											"Keep the passphrase this retained workspace was made with in your secret store as HOBO_PULUMI_STATE_PASSPHRASE; hobo reads it from there (PULUMI_CONFIG_PASSPHRASE in the environment is not read).",
										]
									: [
											"Install the pinned pulumi CLI (or unset HOBO_PULUMI_LIVE to use the in-memory lane).",
										],
							data: {
								command: "import",
								deploymentId: known,
								engineCode: error.code,
							},
						};
					}
					throw error;
				}
			}

			if (handed.length > 0) return identified(projectDir, tenant, handed);

			const manifest = await loadProjectManifest(projectDir);
			if (!manifest && discovered.length === 0) {
				return {
					ok: false,
					status: "no_bindle",
					code: "HOBO_NO_BINDLE",
					message:
						"hobo import found no readable hobo.bindle.json and discovered no estate in the IaC state backend — nothing to adopt.",
					remediation: [
						"Run `hobo import` from a directory containing a valid hobo.bindle.json, or against a backend holding provisioned resources.",
					],
					data: { command: "import" },
				};
			}

			const declaredResources = manifest ? manifest.value.resources : {};
			const adoptedEntries: Record<string, AdoptedResourceEntry> = {};
			for (const state of discovered) {
				if (Object.hasOwn(declaredResources, state.resource)) {
					continue;
				}
				adoptedEntries[state.resource] = Object.freeze({
					type: "adopted.v1",
					externalId: state.externalId,
					adopted: true,
					outputs: state.outputs,
				});
			}
			const adoptedManifest = {
				schema: "hobo.manifest/v1",
				resources: { ...declaredResources, ...adoptedEntries },
			};
			const resources = Object.keys(adoptedManifest.resources).sort();
			const bindleHash = manifest
				? String(canonicalManifestHash(manifest))
				: `sha256:${createHash("sha256")
						.update(stableJson(cloneAsJson(adoptedManifest)))
						.digest("hex")}`;

			const deploymentId = saveProjectId(projectDir);
			const stream = `deployment:${deploymentId}`;
			const ownerMark = deploymentOwnerMark(tenant, deploymentId);
			const events: EventInput[] = [
				deploymentImported({ deploymentId, bindleHash, resources }),
				...discovered.map(
					(state): EventInput => ({
						type: RESOURCE_ADOPTED_EVENT,
						data: {
							deploymentId,
							resourceId: state.resource,
							externalId: state.externalId,
							stackKey: state.stackKey,
							outputs: state.outputs,
							lifecycle: { reconcile: "drift-detect-only", destroy: "retain" },
						},
					}),
				),
			];
			await runtime.store.append(stream, events, {
				expectedSeq: snapshot.seq,
				actor: IMPORT_ACTOR,
				tenant,
			});
			for (const resource of resources) {
				emitProgress(
					`adopted ${resource}${adoptedEntries[resource] ? " (discovered)" : ""}`,
				);
			}

			const view = deploymentViewProjection.get(
				await deploymentViewProjection.rebuildFromZero(runtime.store, stream),
				deploymentId,
			);

			return {
				ok: true,
				status: "imported",
				code: "HOBO_OK",
				message: `hobo import: adopted ${resources.length} resource(s) into "${deploymentId}" (${discovered.length} discovered from the estate; no provisioning ran).`,
				remediation: [
					`Commit ${PROJECT_FILE}, which says which resources are this project's.`,
				],
				data: {
					command: "import",
					deploymentId,
					ownerMark,
					bindleHash,
					imported: view?.imported ?? true,
					deploymentStatus: view?.status ?? "deployed",
					resources: view?.resources ?? {},
					discovered: discovered.map((state) => state.resource),
					declared: Object.keys(declaredResources).sort(),
					adoptedManifest,
				},
			};
		},
	};
}
