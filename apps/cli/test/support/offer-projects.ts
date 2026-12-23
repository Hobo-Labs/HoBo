import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	computeEvidenceDigest,
	parseTrustEvidence,
	type TrustEvidenceInput,
} from "@hobo/manifest-trust";
import { EVIDENCE_DIRECTORY } from "../../src/recipe-plane.js";
import { TRUST_ROOTS_DIRECTORY } from "../../src/trust-root.js";

const DAY = 86_400_000;
export type OfferKeys = ReturnType<typeof generateKeyPairSync>;
export const createOfferKeys = (): OfferKeys => generateKeyPairSync("ed25519");

export interface OfferProject {
	readonly name: string;
	readonly resources: Readonly<Record<string, "web" | "kv" | "schedule">>;
	readonly require?: readonly string[];
	readonly recipes?: "netlify-report" | "stateful-assistant";
}

export async function writeOfferProject(
	dir: string,
	{ name, resources, require = [], recipes }: OfferProject,
): Promise<void> {
	await mkdir(path.join(dir, "src"), { recursive: true });
	const bindle = {
		name,
		resources: Object.fromEntries(
			Object.entries(resources).map(([resource, kind]) => [
				resource,
				{
					kind,
					name: resource,
					stableId: `${kind}:${resource}`,
					declaredAllow: [],
					annotations: [],
					dependsOn: [],
				},
			]),
		),
		edges: [],
		requirements: { require, prefer: [], runtimes: [], labels: {} },
	};
	await writeFile(
		path.join(dir, "src", "bindle.mjs"),
		`export default { ...${JSON.stringify(bindle)}, entrypoint: () => undefined };\n`,
	);
	if (recipes === undefined) return;
	const fixture = new URL(`../fixtures/offers/${recipes}.ts`, import.meta.url);
	await mkdir(path.join(dir, ".hobo"));
	await writeFile(
		path.join(dir, ".hobo", "recipes.mjs"),
		`export { default } from ${JSON.stringify(fixture.href)};\n`,
	);
}

export async function publishTrustRoot(
	home: string,
	keys: OfferKeys,
	providerIds: readonly string[],
): Promise<void> {
	const directory = path.join(home, TRUST_ROOTS_DIRECTORY);
	await mkdir(directory, { recursive: true });
	await writeFile(
		path.join(directory, "operator.json"),
		JSON.stringify({
			id: "operator-root/v1",
			publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }),
			providerIds,
		}),
	);
}

export async function publishOfferEvidence(
	home: string,
	keys: OfferKeys,
	now: number,
	product: Pick<TrustEvidenceInput, "providerId" | "productDefinitionId"> &
		Partial<TrustEvidenceInput>,
): Promise<void> {
	const body = {
		schemaVersion: "hobo.trust-evidence/v1",
		adapterVersion: "1.0.0",
		providerClass: "verified-emerging",
		testedAt: now - DAY,
		expiresAt: now + 30 * DAY,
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
			{ url: "https://docs.example.com/claims", checkedAt: "2024-10-01" },
		],
		evidenceDigest: `sha256:${"0".repeat(64)}`,
		signature: "unsigned",
		...product,
	} satisfies TrustEvidenceInput;
	const evidenceDigest = computeEvidenceDigest(parseTrustEvidence(body));
	const signature = `ed25519:${signBytes(null, Buffer.from(evidenceDigest), keys.privateKey).toString("base64")}`;
	const directory = path.join(home, EVIDENCE_DIRECTORY);
	await mkdir(directory, { recursive: true });
	await writeFile(
		path.join(directory, `${product.providerId}.json`),
		JSON.stringify({ ...body, evidenceDigest, signature }),
	);
}
