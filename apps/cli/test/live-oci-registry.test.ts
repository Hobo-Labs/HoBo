import {
	OCI_REGISTRY_IMAGE_PRODUCT_ID,
	ociRegistryResolverRegistry,
} from "@hobo/cloud-oci-registry";
import { createBoundedFetchTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";

import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";

const PASSWORD_REF = ownerEntry("OCI_REGISTRY_PASSWORD");
const session = await establishLiveOwnerSession();

const live = {
	host: process.env.HOBO_OCI_LIVE_HOST,
	repository: process.env.HOBO_OCI_LIVE_REPOSITORY,
	digest: process.env.HOBO_OCI_LIVE_DIGEST,
	realm: process.env.HOBO_OCI_LIVE_REALM,
	username: process.env.HOBO_OCI_LIVE_USERNAME,
};
const ready = session.established && Object.values(live).every(Boolean);

describe.skipIf(!ready)(
	`OCI registry live lane (read-only; needs ${PASSWORD_REF} in the owner's store session: ${OWNER_SESSION_PRECONDITION}; and HOBO_OCI_LIVE_HOST, _REPOSITORY, _DIGEST, _REALM, _USERNAME naming the image to observe)`,
	() => {
		it("observes a real registry image by digest", async () => {
			let password = "";
			const resolver = ociRegistryResolverRegistry({
				registry: { host: String(live.host), authRealms: [String(live.realm)] },
				resolveCredential: async (ref) => {
					password = await session.resolve(
						ref,
						`oci-registry://registries/${encodeURIComponent(String(live.host))}`,
					);
					return { kind: "basic", username: String(live.username), password };
				},
			}).get(OCI_REGISTRY_IMAGE_PRODUCT_ID);
			const read = await resolver?.read?.(
				{
					ref: {
						slot: "service",
						productId: OCI_REGISTRY_IMAGE_PRODUCT_ID,
						logicalId: "live",
					},
					desired: {
						registry: String(live.host),
						repository: String(live.repository),
						digest: String(live.digest),
					},
					credentialRef: PASSWORD_REF,
				},
				createBoundedFetchTransport({ fetchImpl: globalThis.fetch }),
			);
			expect(password).not.toBe("");
			expect(read?.outputs.manifestPresent).toBe(true);
			expect(JSON.stringify(read)).not.toContain(password);
		}, 30_000);
	},
);
