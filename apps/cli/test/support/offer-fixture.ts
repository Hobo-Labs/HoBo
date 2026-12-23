import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID } from "@hobo/cloud-netlify";
import { computeEvidenceDigest } from "@hobo/manifest-trust";
import { afterEach } from "vitest";
import { EVIDENCE_DIRECTORY } from "../../src/recipe-plane.js";
import { TRUST_ROOTS_DIRECTORY } from "../../src/trust-root.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs) await rm(dir, { recursive: true, force: true });
	dirs.length = 0;
});

export const NOW = 1_754_700_000_000;
export const DAY = 24 * 60 * 60 * 1000;
export const RECIPE_ID = "recipe.netlify.claimable-generated-report/v1";

const keyPair = generateKeyPairSync("ed25519");

export async function writeBindle(
	dir: string,
	resource = "site",
	extra: readonly string[] = [],
): Promise<void> {
	await writeFile(
		path.join(dir, "src", "bindle.mjs"),
		[
			"export default {",
			'  name: "generated-report",',
			"  resources: {",
			`    ${resource}: {`,
			'      kind: "web",',
			`      name: ${JSON.stringify(resource)},`,
			`      stableId: ${JSON.stringify(`web:${resource}`)},`,
			"      declaredAllow: [],",
			"      annotations: [],",
			"      dependsOn: [],",
			"    },",
			...extra,
			"  },",
			"  edges: [],",
			"  requirements: { require: [], prefer: [], runtimes: [], labels: {} },",
			"  entrypoint: () => undefined,",
			"};",
			"",
		].join("\n"),
	);
}

export async function writeRecipe(
	dir: string,
	mutation = "(recipe) => recipe",
): Promise<void> {
	const recipes = new URL(
		"../fixtures/offers/netlify-report.ts",
		import.meta.url,
	);
	await mkdir(path.join(dir, ".hobo"), { recursive: true });
	await writeFile(
		path.join(dir, ".hobo", "recipes.mjs"),
		[
			`import recipes, { otherSite } from ${JSON.stringify(recipes.href)};`,
			`export default recipes.map(${mutation});`,
			"void otherSite;",
			"",
		].join("\n"),
	);
}

export async function projectWithStaticSite(
	installRecipe = true,
): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-offer-accept-"));
	dirs.push(dir);
	await mkdir(path.join(dir, "src"), { recursive: true });
	await writeBindle(dir);
	if (installRecipe) await writeRecipe(dir);
	return dir;
}

export async function publishNetlifyEvidence(
	home: string,
	options: { readonly signWith?: ReturnType<typeof generateKeyPairSync> } = {},
): Promise<void> {
	const body = {
		schemaVersion: "hobo.trust-evidence/v1",
		providerId: "netlify",
		productDefinitionId: NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID,
		adapterVersion: "1.0.0",
		providerClass: "verified-emerging",
		testedAt: NOW - DAY,
		expiresAt: NOW + 30 * DAY,
		checks: {
			"bootstrap.official-contract": "pass",
			"claim.documented-contract": "pass",
			"conformance.suite": "pass",
			"credential.rotation": "pass",
			"portability.standard-binding": "pass",
		},
		creatorAuthorityAfterClaim: "rotatable",
		claimActionCount: 1,
		realizations: ["native"],
		sponsorBacked: false,
		sourceRefs: [
			{
				url: "https://docs.netlify.com/api-and-cli-guides/cli-guides/get-started-with-cli/",
				checkedAt: "2026-08-08",
			},
		],
	} as const;
	const evidenceDigest = computeEvidenceDigest({
		...body,
		evidenceDigest: "",
		signature: "",
	} as never);
	const signature = `ed25519:${signBytes(
		null,
		Buffer.from(evidenceDigest, "utf8"),
		(options.signWith ?? keyPair).privateKey,
	).toString("base64")}`;

	const directory = path.join(home, EVIDENCE_DIRECTORY);
	await mkdir(directory, { recursive: true });
	await writeFile(
		path.join(directory, "netlify.json"),
		JSON.stringify({ ...body, evidenceDigest, signature }, null, 2),
	);
}

export async function publishTrustRoot(home: string): Promise<void> {
	const directory = path.join(home, TRUST_ROOTS_DIRECTORY);
	await mkdir(directory, { recursive: true });
	await writeFile(
		path.join(directory, "operator.json"),
		JSON.stringify({
			id: "operator-root/v1",
			publicKeyPem: keyPair.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			providerIds: ["netlify"],
		}),
	);
}

export async function tempHome(prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
