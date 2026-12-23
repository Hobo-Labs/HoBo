import { type HttpTransport, ResolverError } from "@hobo/core";
import { parseJsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";

import pact from "../contracts/provider-convex-boundary.pact.json" with {
	type: "json",
};
import {
	CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID,
	convexResolverRegistry,
	createConvexProvider,
	realizeResourcePlan,
} from "../src/index.js";

const [publishManifest, realize, missingCredential] = pact.interactions;

describe("Convex provider boundary pact", () => {
	it("replays every recorded interaction", () => {
		expect(pact.interactions).toHaveLength(3);
	});

	it(publishManifest.description, () => {
		const recorded = publishManifest.response.body;
		const { providerId, published } =
			createConvexProvider().capabilityManifest();

		expect(providerId).toBe(recorded.providerId);
		expect(Object.keys(published).sort()).toEqual(
			[...recorded.documents].sort(),
		);
		expect(
			parseJsonObject(published["/.well-known/capability-manifest/index.json"]),
		).toMatchObject({ manifestSchema: recorded.manifestSchema });
		expect(
			parseJsonObject(published["/.well-known/capability-manifest/auth.json"]),
		).toMatchObject(recorded.auth);
	});

	it(realize.description, () => {
		expect(realizeResourcePlan(realize.request.body)).toMatchObject(
			realize.response.body,
		);
	});

	it(missingCredential.description, async () => {
		const desired = missingCredential.request.body;
		const recorded = missingCredential.response.body;
		let managementRequests = 0;
		const transport: HttpTransport = async () => {
			managementRequests += 1;
			throw new Error("no management request may be sent");
		};
		const resolver = convexResolverRegistry({
			teamId: desired.teamId,
			projectId: desired.projectId,
			resolveCredential: async () => "",
		}).get(CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID);

		if (resolver === undefined) throw new Error("no cloud deployment resolver");

		const refused = resolver.reconcile(
			{
				ref: {
					slot: "api",
					productId: CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID,
					logicalId: "backend",
				},
				desired,
				credentialRef: "vault://convex/team",
			},
			transport,
		);

		await expect(refused).rejects.toThrow(
			expect.objectContaining({
				name: ResolverError.name,
				code: recorded.code,
				message: expect.stringContaining(recorded.credential),
			}),
		);
		expect(managementRequests).toBe(recorded.managementRequests);
	});
});
