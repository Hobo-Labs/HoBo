import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	NPM_PACKAGE_VERSION_PRODUCT_ID,
	npmResolverRegistry,
} from "@hobo/cloud-npm";
import { createBoundedFetchTransport, type ResolveRequest } from "@hobo/core";
import { describe, expect, it } from "vitest";

import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";

const TOKEN_REF = ownerEntry("NPM_TOKEN");
const session = await establishLiveOwnerSession();

const live = {
	registry: process.env.HOBO_NPM_LIVE_REGISTRY,
	packageName: process.env.HOBO_NPM_LIVE_PACKAGE,
	version: process.env.HOBO_NPM_LIVE_VERSION,
	distTag: process.env.HOBO_NPM_LIVE_DIST_TAG,
	tarball: process.env.HOBO_NPM_LIVE_TARBALL,
};
const promoteTag = process.env.HOBO_NPM_LIVE_PROMOTE_TAG;
const ready = session.established && Object.values(live).every(Boolean);
const NEEDS = `needs ${TOKEN_REF} in the owner's store session (${OWNER_SESSION_PRECONDITION}) and HOBO_NPM_LIVE_REGISTRY=https://registry.npmjs.org, HOBO_NPM_LIVE_PACKAGE, HOBO_NPM_LIVE_VERSION, HOBO_NPM_LIVE_DIST_TAG, HOBO_NPM_LIVE_TARBALL=<path to the published .tgz>`;

async function resolveOnce(distTag: string, write: boolean) {
	const bytes = new Uint8Array(readFileSync(String(live.tarball)));
	let token = "";
	const resolver = npmResolverRegistry({
		registry: { kind: "npmjs" },
		auth: "token",
		resolveCredential: async (ref) => {
			token = await session.resolve(
				ref,
				`npm://registries/${encodeURIComponent(String(live.registry))}`,
			);
			return token;
		},
		artifacts: { get: async () => bytes },
	}).get(NPM_PACKAGE_VERSION_PRODUCT_ID);
	const request: ResolveRequest = {
		ref: {
			slot: "service",
			productId: NPM_PACKAGE_VERSION_PRODUCT_ID,
			logicalId: "live",
		},
		desired: {
			registry: String(live.registry),
			packageName: String(live.packageName),
			version: String(live.version),
			distTag,
			artifactDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
		},
		credentialRef: TOKEN_REF,
	};
	const transport = createBoundedFetchTransport({
		fetchImpl: globalThis.fetch,
	});
	const outcome = write
		? await resolver?.reconcile(request, transport)
		: await resolver?.read?.(request, transport);
	return { outcome, token };
}

describe.skipIf(!ready)(`npm live lane (read-only; ${NEEDS})`, () => {
	it("observes a published version by integrity without mutating anything", async () => {
		const { outcome, token } = await resolveOnce(String(live.distTag), false);
		expect(token).not.toBe("");
		expect(outcome?.physicalId).toBe(`${live.packageName}@${live.version}`);
		expect(JSON.stringify(outcome)).not.toContain(token);
	}, 30_000);
});

describe.skipIf(!(ready && promoteTag))(
	`npm live lane (writes one dist-tag; ${NEEDS}, plus HOBO_NPM_LIVE_PROMOTE_TAG=<scratch tag> on a scoped package)`,
	() => {
		it("moves a dist-tag on a scoped package through the unescaped route and observes it", async () => {
			expect(String(live.packageName).startsWith("@")).toBe(true);
			const { outcome, token } = await resolveOnce(String(promoteTag), true);
			expect(outcome?.outputs.distTagVersion).toBe(live.version);
			expect(JSON.stringify(outcome)).not.toContain(token);
		}, 30_000);
	},
);
