import { createHash } from "node:crypto";
import {
	actionsAttestBundle,
	actionsAttestStatement,
	type BundleOptions,
	createTestTrustRoot,
} from "@hobo/cd-core/testing/sigstore";
import { RUNNER_RELEASE_ARTIFACTS } from "@hobo/ci-gh-actions";
import type { HttpTransport } from "@hobo/core";
import { RUNNER_RELEASE_TRUST } from "../../src/cd-runner-release-trust.js";

const NAME = `index.${RUNNER_RELEASE_ARTIFACTS.workerRelease}.json`;
const REPOSITORY = "https://ghcr.io/v2/hobo-labs/hobo/hobo-ci-worker";
const hexOf = (body: string) => createHash("sha256").update(body).digest("hex");

export class SignedRunnerReleases {
	readonly root = createTestTrustRoot();
	readonly trustPolicy = {
		...RUNNER_RELEASE_TRUST,
		sigstore: {
			...RUNNER_RELEASE_TRUST.sigstore,
			trustedRoot: this.root.trustedRoot,
		},
	};
	readonly files = new Map<string, string>();
	readonly #items: Record<string, string | number>[] = [];
	readonly #tags = new Map<string, string>();

	constructor(
		private readonly base: string,
		private readonly now: () => number,
	) {}

	publish(
		index: number,
		body: string,
		signing: Partial<BundleOptions> &
			Readonly<{ builder?: string; root?: typeof this.root }> = {},
	) {
		const version = `release-2026122600000${index}-v${hexOf(body).slice(0, 12)}`;
		const release = hexOf(body);
		this.#items.push({
			version,
			url: `${this.base}${release}.mjs`,
			digest: `sha256:${release}`,
			size: body.length,
			mediaType: "text/javascript",
		});
		this.#tags.set(
			version,
			JSON.stringify({
				schemaVersion: 2,
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				config: {
					mediaType: "application/vnd.oci.image.config.v1+json",
					digest: `sha256:${"0".repeat(64)}`,
					size: 2,
				},
				layers: [],
				annotations: { "org.opencontainers.image.version": version },
			}),
		);
		const listing = JSON.stringify({ items: this.#items });
		const [signer = ""] = RUNNER_RELEASE_TRUST.signerIdentities;
		this.files.set(`${this.base}${release}.mjs`, body);
		this.files.set(`${this.base}${NAME}`, listing);
		this.files.set(
			`${this.base}${NAME}.sigstore.json`,
			JSON.stringify(
				actionsAttestBundle(signing.root ?? this.root, {
					statement: actionsAttestStatement(
						[
							{ name: `${release}.mjs`, sha256: release },
							{ name: NAME, sha256: hexOf(listing) },
						],
						signing.builder ?? signer,
					),
					signedAtMs: this.now(),
					san: signer,
					...signing,
				}),
			),
		);
		return { version, digest: `sha256:${release}` };
	}

	readonly http: HttpTransport = async ({ url }) => {
		const { pathname, origin } = new URL(url);
		const path = `${origin}${pathname}`;
		const file = this.files.get(path);
		if (file !== undefined) return { status: 200, headers: {}, body: file };
		if (path === `${REPOSITORY}/tags/list`)
			return {
				status: 200,
				headers: {},
				body: JSON.stringify({ tags: [...this.#tags.keys()] }),
			};
		for (const [tag, body] of this.#tags) {
			const digest = `sha256:${hexOf(body)}`;
			if (
				[tag, digest].some((ref) => path === `${REPOSITORY}/manifests/${ref}`)
			)
				return {
					status: 200,
					headers: {
						"content-type": "application/vnd.oci.image.manifest.v1+json",
						"docker-content-digest": digest,
					},
					body,
				};
		}
		return { status: 404, headers: {}, body: "" };
	};
}
