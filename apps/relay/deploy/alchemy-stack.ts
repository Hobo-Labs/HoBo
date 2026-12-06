import { homedir } from "node:os";
import { join } from "node:path";
import { Stage } from "@hobo/iac-alchemy/environments";
import {
	VercelCloudProviders,
	VercelProject,
	VercelServiceDeployment,
} from "@hobo/yard-vercel/provider";
import * as Effect from "effect/Effect";
import {
	createRelayVercelClient,
	type RelayAlchemyClientOptions,
} from "./alchemy-client.js";
import {
	loadRelayOwnerCredentials,
	type RelayOwnerCredentials,
	type RelayOwnerStoreOpener,
} from "./owner-credentials.js";
import { RELAY_PLACEMENT } from "./yard.js";

export const RELAY_STACK = "hobo-ci-relay";
export const RELAY_REGIONS: readonly string[] = ["iad1"];
const VERCEL_TOKEN_LOCATOR = "owner://VERCEL_TOKEN";

export function relayTargetForStage(stage: string): "preview" | "production" {
	return stage === "production" || stage === "prod" ? "production" : "preview";
}

export function relayAlchemyProgram(commit: string) {
	return Effect.gen(function* () {
		const target = relayTargetForStage(yield* Stage);
		const project = yield* VercelProject("RelayProject", {
			name: RELAY_PLACEMENT.project,
			gitLink: "disabled",
			regions: RELAY_REGIONS,
			credentialLocator: VERCEL_TOKEN_LOCATOR,
		});
		const deployment = yield* VercelServiceDeployment("RelayDeployment", {
			projectId: project.projectId,
			serviceName: RELAY_PLACEMENT.project,
			artifactDigest: commit,
			runtime: "nodejs24.x",
			regions: RELAY_REGIONS,
			target,
			credentialLocator: VERCEL_TOKEN_LOCATOR,
		});
		return {
			projectId: project.projectId,
			deploymentId: deployment.deploymentId,
			url: deployment.url,
			target: deployment.target,
			commit: deployment.artifactDigest,
		};
	});
}

export function relayAlchemyProviders(
	input: Omit<RelayAlchemyClientOptions, "credentials" | "home"> & {
		readonly open: RelayOwnerStoreOpener;
		readonly home?: string;
	},
) {
	let loaded: Promise<RelayOwnerCredentials> | undefined;
	const credentials = () => {
		loaded ??= loadRelayOwnerCredentials(input.open).catch((error) => {
			loaded = undefined;
			throw error;
		});
		return loaded;
	};
	return VercelCloudProviders({
		client: createRelayVercelClient({
			...input,
			home: input.home ?? join(homedir(), ".hobo"),
			credentials,
		}),
		resolveCredential: async (locator) => {
			if (locator !== VERCEL_TOKEN_LOCATOR)
				throw new Error(
					`The relay stack resolves only ${VERCEL_TOKEN_LOCATOR}.`,
				);
			return (await credentials()).token;
		},
	});
}
