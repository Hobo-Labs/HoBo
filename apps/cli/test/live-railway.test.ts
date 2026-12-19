import {
	RAILWAY_SERVICE_PRODUCT_ID,
	railwayResolverRegistry,
} from "@hobo/cloud-railway";
import { createBoundedFetchTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";

import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";

const TOKEN_REF = ownerEntry("RAILWAY_PROJECT_TOKEN");
const session = await establishLiveOwnerSession();

const live = {
	projectId: process.env.RAILWAY_LIVE_PROJECT_ID,
	environmentId: process.env.RAILWAY_LIVE_ENVIRONMENT_ID,
	serviceId: process.env.RAILWAY_LIVE_SERVICE_ID,
	deploymentId: process.env.RAILWAY_LIVE_DEPLOYMENT_ID,
};
const ready = session.established && Object.values(live).every(Boolean);

describe.skipIf(!ready)(
	`Railway live lane (read-only; needs ${TOKEN_REF} in the owner's store session: ${OWNER_SESSION_PRECONDITION}; and RAILWAY_LIVE_PROJECT_ID, RAILWAY_LIVE_ENVIRONMENT_ID, RAILWAY_LIVE_SERVICE_ID, RAILWAY_LIVE_DEPLOYMENT_ID naming the deployment to observe)`,
	() => {
		it("observes the named deployment without mutating it", async () => {
			let token = "";
			const outcome = await railwayResolverRegistry({
				projectId: String(live.projectId),
				environmentId: String(live.environmentId),
				resolveCredential: async (ref) => {
					token = await session.resolve(
						ref,
						`railway://projects/${live.projectId}/environments/${live.environmentId}`,
					);
					return token;
				},
			})
				.get(RAILWAY_SERVICE_PRODUCT_ID)
				?.read?.(
					{
						ref: {
							slot: "service",
							productId: RAILWAY_SERVICE_PRODUCT_ID,
							logicalId: "live",
							physicalId: String(live.deploymentId),
						},
						desired: {
							projectId: String(live.projectId),
							environmentId: String(live.environmentId),
							serviceId: String(live.serviceId),
						},
						credentialRef: TOKEN_REF,
					},
					createBoundedFetchTransport({ fetchImpl: globalThis.fetch }),
				);
			expect(token).not.toBe("");
			expect(outcome?.physicalId).toBe(live.deploymentId);
			expect(JSON.stringify(outcome)).not.toContain(token);
		}, 30_000);
	},
);
