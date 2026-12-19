import { createHash } from "node:crypto";
import {
	GITHUB_PAGES_SITE_PRODUCT_ID,
	githubResolverRegistry,
	STATIC_SITE_TREE_CONTRACT,
} from "@hobo/cloud-github";
import { createBoundedFetchTransport } from "@hobo/core";
import { githubAppInstallationRef } from "@hobo/secrets-locators/github-app";
import { describe, expect, it } from "vitest";

import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
} from "./support/live-owner-session.js";

const session = await establishLiveOwnerSession("ci");

const live = {
	owner: process.env.HOBO_GITHUB_PAGES_LIVE_OWNER,
	repo: process.env.HOBO_GITHUB_PAGES_LIVE_REPO,
	branch: process.env.HOBO_GITHUB_PAGES_LIVE_BRANCH,
};
const ready = session.established && Object.values(live).every(Boolean);

function digestOf(bytes: Uint8Array): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

const page = new TextEncoder().encode("<h1>live</h1>\n");
const index = new TextEncoder().encode(
	JSON.stringify({
		contract: STATIC_SITE_TREE_CONTRACT,
		files: [
			{ path: "index.html", digest: digestOf(page), size: page.byteLength },
		],
	}),
);
const blobs = new Map([
	[digestOf(index), index],
	[digestOf(page), page],
]);

describe.skipIf(!ready)(
	`GitHub Pages live lane (read-only; needs HoBo's GitHub App installed on the repository, with its app id and key in the owner's CI store session: ${OWNER_SESSION_PRECONDITION}; and HOBO_GITHUB_PAGES_LIVE_OWNER, HOBO_GITHUB_PAGES_LIVE_REPO, HOBO_GITHUB_PAGES_LIVE_BRANCH for a repository whose Pages site publishes from that branch at /)`,
	() => {
		it("observes the published site without mutating anything", async () => {
			let token = "";
			const outcome = await githubResolverRegistry({
				api: { kind: "github.com" },
				resolveCredential: async (ref) => {
					token = await session.resolve(ref, "github-pages");
					return token;
				},
				artifacts: { get: async (digest) => blobs.get(digest) },
			})
				.get(GITHUB_PAGES_SITE_PRODUCT_ID)
				?.read?.(
					{
						ref: {
							slot: "web",
							productId: GITHUB_PAGES_SITE_PRODUCT_ID,
							logicalId: "live",
						},
						desired: {
							owner: String(live.owner),
							repo: String(live.repo),
							publishMode: "branch",
							branch: String(live.branch),
							path: "/",
							artifactDigest: digestOf(index),
						},
						credentialRef: githubAppInstallationRef(
							`${live.owner}/${live.repo}`,
						),
					},
					async (entry) => {
						if (entry.method !== "GET")
							throw new Error("live lane is read-only");
						return createBoundedFetchTransport({ fetchImpl: globalThis.fetch })(
							entry,
						);
					},
				);
			expect(token).not.toBe("");
			expect(outcome?.physicalId).toBe(`${live.owner}/${live.repo}`);
			expect(outcome?.outputs.headCommitSha).toMatch(/^[0-9a-f]{40}$/u);
			expect(JSON.stringify(outcome)).not.toContain(token);
		}, 30_000);
	},
);
