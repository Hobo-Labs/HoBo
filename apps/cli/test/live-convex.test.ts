import type { OwnerChannel } from "@hobo/ci-cli";
import { machineRunner, whichOnPath } from "@hobo/ci-cli";
import { createBoundedFetchTransport } from "@hobo/core";
import {
	CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID,
	CONVEX_TEAM_ACCESS_TOKEN_ENTRY,
	convexResolverRegistry,
} from "@hobo/data-convex";
import { afterAll, describe, expect, it } from "vitest";

import {
	createOwnerStoreSessions,
	OWNER_CREDENTIAL_SCHEME,
	ownerChannelSignIn,
} from "../src/owner-store-session.js";

const TEAM_ACCESS_TOKEN_REF = `${OWNER_CREDENTIAL_SCHEME}${CONVEX_TEAM_ACCESS_TOKEN_ENTRY}`;
const CONVEX_CREDENTIAL_SCOPE = "convex://management-api";

const owner: OwnerChannel = {
	async openUrl(url, message) {
		process.stderr.write(`${message}\n${url}\n`);
	},
	async captureSecret() {
		return undefined;
	},
	holds() {
		return false;
	},
};

const sessions = createOwnerStoreSessions({
	signIn: ownerChannelSignIn({
		owner,
		deps: {
			runCommand: machineRunner(),
			which: (bin) => whichOnPath(bin),
		},
	}),
});
const cwd = process.cwd();
const established = await sessions.establish(cwd);

afterAll(() => sessions.close());

const deployment = {
	teamId: process.env.CONVEX_LIVE_TEAM_ID,
	projectId: process.env.CONVEX_LIVE_PROJECT_ID,
	deploymentName: process.env.CONVEX_LIVE_DEPLOYMENT_NAME,
	deploymentType: process.env.CONVEX_LIVE_DEPLOYMENT_TYPE,
};

describe.skipIf(
	established.status !== "established" ||
		!Object.values(deployment).every(Boolean),
)(
	`Convex live read-only smoke (needs ${TEAM_ACCESS_TOKEN_REF} in the owner's store session: run HoBo MCP's choose_secret_store first; and CONVEX_LIVE_TEAM_ID, CONVEX_LIVE_PROJECT_ID, CONVEX_LIVE_DEPLOYMENT_NAME, CONVEX_LIVE_DEPLOYMENT_TYPE naming the deployment to observe)`,
	() => {
		it("observes the named deployment without mutating anything", async () => {
			const credentials = sessions.credentials(cwd);
			let token = "";
			const outcome = await convexResolverRegistry({
				teamId: String(deployment.teamId),
				projectId: String(deployment.projectId),
				resolveCredential: async (ref) => {
					const material = await credentials.resolve(
						ref,
						CONVEX_CREDENTIAL_SCOPE,
					);
					token = material.token ?? "";
					return token;
				},
			})
				.get(CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID)
				?.read?.(
					{
						ref: {
							slot: "api",
							productId: CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID,
							logicalId: "live",
						},
						desired: {
							teamId: String(deployment.teamId),
							projectId: String(deployment.projectId),
							deploymentName: String(deployment.deploymentName),
							deploymentType: String(deployment.deploymentType),
						},
						credentialRef: TEAM_ACCESS_TOKEN_REF,
					},
					createBoundedFetchTransport({ fetchImpl: globalThis.fetch }),
				);
			expect(token).not.toBe("");
			expect(outcome?.physicalId).toBe(deployment.deploymentName);
			expect(JSON.stringify(outcome)).not.toContain(token);
		}, 30_000);
	},
);
