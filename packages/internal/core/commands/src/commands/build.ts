import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { create } from "@bufbuild/protobuf";
import type {
	ArtifactKind as BuildArtifactKind,
	BuildResult,
} from "@hobo/app-build";
import { type RunBuildOptions, runBuild } from "@hobo/app-build";
import { canonicalManifestHash, serializeManifest } from "@hobo/bindles";
import type { CdContext } from "@hobo/cd-core";
import {
	ArtifactKind,
	type ArtifactRef,
	BUILD_MANIFEST_SCHEMA,
	BuildManifestRecordSchema,
} from "@hobo/cd-core";
import type { CommandResult } from "@hobo/cli-shell";
import type { JsonObject } from "@hobo/core";
import {
	BUILD_FILE,
	createFixtureSession,
	DECLARATION_ARTIFACT,
	DECLARATION_MEDIA_TYPE,
	loadSession,
	type YardDelivery,
	type YardSession,
} from "@hobo/deployment-client";
import { BuildError, remediationFor } from "../build/errors.js";
import { parseBuildRequestFromInvocation } from "../build/parse.js";
import { loadProjectManifest } from "../cloud/manifest.js";
import { saveProjectId } from "../cloud/project-id.js";
import type { CommandModule } from "../shell/registry.js";

export {
	BUILD_MANIFEST_PATH,
	type BuildRequest,
	type BuildResult,
	parseBuildManifest,
	parseServiceDeclaration,
	runBuild,
	writeBuildFixtureProject,
} from "@hobo/app-build";
export { BuildCliError, BuildError } from "../build/errors.js";
export { parseBuildRequestFromInvocation };

export const BUILD_ARTIFACT_KIND: Readonly<
	Record<BuildArtifactKind, ArtifactKind>
> = Object.freeze({
	"wasm-component": ArtifactKind.WASM_COMPONENT,
	"oci-container": ArtifactKind.OCI_IMAGE,
	"node-app": ArtifactKind.FUNCTION_BUNDLE,
});

export const BUILD_BUILD_REFUSAL = Object.freeze({
	digestMismatch: "HOBO_BUILD_BUILD_DIGEST_MISMATCH",
	unreadable: "HOBO_BUILD_BUILD_ARTIFACT_UNREADABLE",
	declarationMismatch: "HOBO_BUILD_BUILD_DECLARATION_MISMATCH",
	manifestRefused: "HOBO_BUILD_BUILD_MANIFEST_REFUSED",
} as const);

export interface BuildCommandOptions
	extends Pick<
		RunBuildOptions,
		| "componentize"
		| "realComponentizeFactory"
		| "requireRealComponentize"
		| "containerBuild"
	> {
	readonly delivery?: YardDelivery | undefined;
	readonly session?: YardSession | undefined;
}

type BuildEmitted =
	| Readonly<{ ok: true; data: JsonObject }>
	| Readonly<{
			ok: false;
			code: string;
			message: string;
			remediation: string[];
			detail: JsonObject;
	  }>;

async function emitBuild(
	projectRoot: string,
	build: BuildResult,
	delivery: YardDelivery,
	session: YardSession,
): Promise<BuildEmitted> {
	const bindle = await loadProjectManifest(projectRoot);
	if (!bindle)
		return {
			ok: true,
			data: {
				skipped:
					"no hobo.manifest/v1 declaration in this project; `hobo up` records builds from the declaration it deploys",
			},
		};
	const { cd } = delivery;
	const ctx: CdContext = {
		tenant: session.tenant,
		principal: session.principal,
		now: delivery.now ?? (() => Date.now()),
	};
	const artifacts: ArtifactRef[] = [];
	for (const artifact of build.artifacts) {
		let bytes: Uint8Array;
		try {
			bytes = await readFile(join(projectRoot, artifact.path));
		} catch (error) {
			return {
				ok: false,
				code: BUILD_BUILD_REFUSAL.unreadable,
				message: `artifact ${artifact.service} at ${artifact.path} could not be read for the artifact store`,
				remediation: [
					"Run `hobo build` again; do not edit .hobo/build by hand.",
				],
				detail: {
					service: artifact.service,
					path: artifact.path,
					cause: error instanceof Error ? error.message : String(error),
				},
			};
		}
		const stored = await cd.artifacts.put(
			bytes,
			{
				name: artifact.service,
				kind: BUILD_ARTIFACT_KIND[artifact.kind],
				mediaType: artifact.mediaType,
			},
			ctx,
		);
		if (stored.digest !== artifact.digest)
			return {
				ok: false,
				code: BUILD_BUILD_REFUSAL.digestMismatch,
				message: `the ${cd.artifacts.backend} artifact store addressed ${artifact.service} as ${stored.digest}; the build recorded ${artifact.digest}`,
				remediation: [
					"Configure an artifact store that addresses bytes by their sha256 digest.",
					"Then run `hobo build` again; no build was written.",
				],
				detail: {
					service: artifact.service,
					stored: stored.digest,
					built: artifact.digest,
				},
			};
		artifacts.push(stored);
	}
	const declarationHash = canonicalManifestHash(bindle);
	const declaration = await cd.artifacts.put(
		new TextEncoder().encode(serializeManifest(bindle)),
		{
			name: DECLARATION_ARTIFACT,
			kind: ArtifactKind.SOURCE_TREE,
			mediaType: DECLARATION_MEDIA_TYPE,
		},
		ctx,
	);
	if (declaration.digest !== declarationHash)
		return {
			ok: false,
			code: BUILD_BUILD_REFUSAL.declarationMismatch,
			message: `the artifact store addressed the declaration as ${declaration.digest}; expected ${declarationHash}`,
			remediation: [
				"Configure an artifact store that addresses bytes by their sha256 digest.",
			],
			detail: { stored: declaration.digest, expected: declarationHash },
		};
	const manifest = create(BuildManifestRecordSchema, {
		schemaVersion: BUILD_MANIFEST_SCHEMA,
		bindle: saveProjectId(projectRoot),
		declarationHash,
		artifacts,
	});
	let document: Uint8Array;
	try {
		document = delivery.buildManifest.write(manifest);
	} catch (error) {
		return {
			ok: false,
			code: BUILD_BUILD_REFUSAL.manifestRefused,
			message: `the build manifest was refused: ${error instanceof Error ? error.message : String(error)}`,
			remediation: [
				"Fix the build inputs named in the message, then run `hobo build` again.",
			],
			detail: {},
		};
	}
	const target = join(projectRoot, BUILD_FILE);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, document);
	return {
		ok: true,
		data: {
			path: BUILD_FILE,
			bindle: manifest.bindle,
			declarationHash,
			artifacts: artifacts.map((item) => ({
				name: item.name,
				kind: ArtifactKind[item.kind] ?? "UNSPECIFIED",
				digest: item.digest,
				coordinate: item.coordinate,
			})),
			store: cd.artifacts.backend,
		},
	};
}

export function createBuildCommand(
	options: BuildCommandOptions = {},
): CommandModule<"build"> {
	const { delivery, session: fixedSession, ...buildOptions } = options;
	return {
		run: async ({ context, flags }): Promise<CommandResult> => {
			try {
				const request = parseBuildRequestFromInvocation(
					context,
					flags,
					process.env,
				);
				const result = await runBuild({ ...request, ...buildOptions });
				let build: JsonObject | undefined;
				if (delivery) {
					const session =
						fixedSession ??
						(await loadSession(request.projectRoot)) ??
						createFixtureSession();
					const emitted = await emitBuild(
						request.projectRoot,
						result,
						delivery,
						session,
					);
					if (!emitted.ok)
						return {
							ok: false,
							status: "error",
							code: emitted.code,
							message: emitted.message,
							remediation: emitted.remediation,
							data: { command: "build", detail: emitted.detail },
						};
					build = emitted.data;
				}
				return {
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: `hobo build ok (${result.artifacts.length} artifacts)`,
					data: {
						command: "build",
						manifest: result.manifest,
						manifestDigest: result.manifestDigest,
						runtimeTarget: request.targetRuntime,
						artifacts: result.artifacts,
						build,
					},
				};
			} catch (error) {
				if (error instanceof BuildError) {
					return {
						ok: false,
						status: "error",
						code: error.code,
						message: error.message,
						remediation: remediationFor(error),
						data: { detail: error.detail },
					};
				}
				throw error;
			}
		},
	};
}
