import {
	createPrivateKey,
	createPublicKey,
	type KeyObject,
	randomUUID,
	sign,
} from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createOwnedOneTimeActionStore } from "@hobo/claims";
import {
	createFetchTransport,
	createNetlifyAnonymousStaticSiteDefinition,
	createNetlifyLiveAdapter,
	createNodeProcessRunner,
	NETLIFY_ANONYMOUS_STATIC_SITE_CANDIDATE,
	NETLIFY_EVIDENCE_CHECKED_AT,
	NETLIFY_SOURCE_REFS,
	type NetlifyLiveAdapter,
	type NetlifyLiveAdapterOptions,
} from "@hobo/cloud-netlify";
import type { CommandResult } from "@hobo/commands";
import { createBoundedFetchTransport } from "@hobo/core";
import { createOwnerAuthority } from "@hobo/identity-core";
import { SecretValue } from "@hobo/manifest-bindings";
import { providerEvidenceExpiresAtMs } from "@hobo/manifest-profiles";
import {
	DEFAULT_TRUST_REQUIREMENT,
	evaluateTrust,
	sha256Of,
} from "@hobo/manifest-trust";
import { parseSecretRef } from "@hobo/secrets-locators";
import { UnsupportedCheckError } from "@hobo/testing-conformance/anonymous";
import {
	LIVE_ENV_KEYS,
	type LiveAdapterModule,
	type LiveCleanupOutcome,
	LiveRunRefusedError,
	runLiveAnonymousConformance,
} from "@hobo/testing-conformance/live";
import { cloneAsJson } from "./json.js";
import {
	EVIDENCE_SIGNING_KEY,
	NETLIFY_OWNER_TOKEN,
	ownerKeys,
} from "./owner-key-vault.js";
import { EVIDENCE_DIRECTORY } from "./recipe-plane.js";
import {
	createTrustRootVerifier,
	loadTrustRoots,
	SIGNATURE_PREFIX,
	TRUST_ROOTS_DIRECTORY,
	type TrustRootRecord,
} from "./trust-root.js";

const PROVIDER = "netlify";
const OWNER_TOKEN_REF = parseSecretRef(
	"hobo-secret://owner/provider-evidence/netlify",
).ref;
const RUN_MS = 2 * 60 * 60 * 1000;
const AGREE = "publish";

type UnsignedLiveAdapter = Omit<
	LiveAdapterModule,
	"ports" | "inapplicableChecks"
> & {
	readonly inapplicableChecks: NetlifyLiveAdapter["inapplicableChecks"];
	readonly ports: Omit<LiveAdapterModule["ports"], "signer">;
};

export interface ProviderEvidenceDeps {
	readonly env?: NodeJS.ProcessEnv;
	readonly now?: () => number;
	readonly interactive?: boolean;
	readonly ask?: (question: string) => Promise<string>;
	readonly tell?: (line: string) => void;
	readonly secret?: (name: string) => string | undefined;
	readonly adapter?: (
		options: NetlifyLiveAdapterOptions,
	) => UnsignedLiveAdapter;
}

function refuse(
	code: string,
	message: string,
	remediation: readonly string[],
): CommandResult {
	return {
		ok: false,
		status: "refused",
		code,
		message: `hobo attest ${PROVIDER}: ${message}`,
		remediation: [...remediation],
	};
}

async function askOnTerminal(question: string): Promise<string> {
	const terminal = createInterface({
		input: process.stdin,
		output: process.stderr,
	});
	try {
		return await terminal.question(question);
	} finally {
		terminal.close();
	}
}

function signingKey(pem: string): KeyObject | undefined {
	try {
		const key = createPrivateKey(pem);
		return key.asymmetricKeyType === "ed25519" ? key : undefined;
	} catch {
		return undefined;
	}
}

function publicPem(key: KeyObject): string {
	return createPublicKey(key)
		.export({ type: "spki", format: "pem" })
		.toString();
}

function rootFor(
	roots: readonly TrustRootRecord[],
	pem: string,
): TrustRootRecord | undefined {
	return roots.find(({ publicKeyPem, providerIds }) => {
		if (providerIds !== undefined && !providerIds.includes(PROVIDER))
			return false;
		try {
			return (
				createPublicKey(publicKeyPem)
					.export({ type: "spki", format: "pem" })
					.toString() === pem
			);
		} catch {
			return false;
		}
	});
}

function memoryCustody(ownerToken: string) {
	const held = new Map<string, string>([[OWNER_TOKEN_REF, ownerToken]]);
	return {
		custody: {
			deposit: async (value: string) => {
				const ref = `hobo-secret://live-run/${PROVIDER}/${randomUUID()}`;
				held.set(ref, value);
				return ref;
			},
		},
		resolver: {
			resolve: async (ref: string) => {
				const value = held.get(ref);
				if (value === undefined)
					throw new Error("this run holds no such secret");
				return new SecretValue(parseSecretRef(ref), value);
			},
		},
	};
}

export async function recordNetlifyEvidence(
	home: string,
	deps: ProviderEvidenceDeps = {},
): Promise<CommandResult> {
	const env = deps.env ?? process.env;
	const now = deps.now ?? Date.now;
	const ask = deps.ask ?? askOnTerminal;
	const tell =
		deps.tell ?? ((line: string) => void process.stderr.write(`${line}\n`));
	const secret = deps.secret ?? ((name: string) => ownerKeys.reveal(name));

	if (!(deps.interactive ?? (process.stdin.isTTY && process.stderr.isTTY)))
		return refuse(
			"HOBO_ATTEST_OWNER_ABSENT",
			"the owner has to claim a site during this run, so it needs a terminal",
			["Run the command yourself in an interactive terminal."],
		);

	if (
		providerEvidenceExpiresAtMs(NETLIFY_EVIDENCE_CHECKED_AT) <=
		now() + RUN_MS
	)
		return refuse(
			"HOBO_ATTEST_SOURCES_EXPIRED",
			`Netlify's pages were last checked on ${NETLIFY_EVIDENCE_CHECKED_AT}, so evidence from a run now would already be refused`,
			[
				`Read these pages again: ${NETLIFY_SOURCE_REFS.map(({ url }) => url).join(", ")}`,
				"Record the day you read them in packages/internal/providers/cloud/netlify/src/definitions.ts, then run this again.",
			],
		);

	const pem = secret(EVIDENCE_SIGNING_KEY);
	const token = secret(NETLIFY_OWNER_TOKEN);
	if (pem === undefined || token === undefined)
		return refuse(
			"HOBO_ATTEST_KEYS_MISSING",
			"your secret store is not connected, so the signing key and your Netlify token cannot be read",
			[
				`Connect your secret store, then add ${EVIDENCE_SIGNING_KEY} and ${NETLIFY_OWNER_TOKEN} to it.`,
			],
		);
	const key = signingKey(pem);
	if (key === undefined)
		return refuse(
			"HOBO_ATTEST_SIGNING_KEY_INVALID",
			`${EVIDENCE_SIGNING_KEY} is not an Ed25519 private key in PEM form`,
			["Create one with `openssl genpkey -algorithm ed25519`."],
		);
	const publicKeyPem = publicPem(key);
	const roots = await loadTrustRoots(home);
	const root = rootFor(roots, publicKeyPem);
	if (root === undefined)
		return refuse(
			"HOBO_ATTEST_KEY_NOT_TRUSTED",
			"this computer does not trust the key that would sign the evidence",
			[
				`To trust it for Netlify only, save this as ${join(home, TRUST_ROOTS_DIRECTORY, "owner.json")}: ${JSON.stringify({ id: "owner", publicKeyPem, providerIds: [PROVIDER] })}`,
			],
		);

	const owners = createOwnerAuthority();
	const { custody, resolver } = memoryCustody(token);
	const adapter = (deps.adapter ?? createNetlifyLiveAdapter)({
		productDefinitionDigest: sha256Of(
			cloneAsJson(createNetlifyAnonymousStaticSiteDefinition()),
		),
		owner: {
			consent: async (statement) => {
				tell(statement);
				tell(
					"The pages are public addresses that ask for a password. Netlify sees your IP address, the test page and your Netlify token. Keep this terminal open for about 70 minutes; if it closes, delete the site you claimed in the Netlify dashboard.",
				);
				return (await ask(`Type "${AGREE}" to start: `)).trim() === AGREE;
			},
			claim: async ({ claimUrl, siteUrl, deadlineMs }) => {
				tell(`Site: ${siteUrl}`);
				tell(`Claim it before ${new Date(deadlineMs).toISOString()}:`);
				tell(claimUrl);
				const landing = await ask(
					"Open that address, claim the site into the team your token belongs to, then paste the address the browser shows: ",
				);
				tell(
					"Checking the claim, then watching the second site until Netlify removes it.",
				);
				return landing;
			},
		},
		ownerTokenRef: OWNER_TOKEN_REF,
		runner: createNodeProcessRunner(),
		env,
		custody,
		resolver,
		oneTimeActions: createOwnedOneTimeActionStore(
			{ seal: (value) => value, open: (value) => value },
			{ identity: owners },
		),
		actionOwner: owners.issue({
			subject: "owner:provider-evidence",
			tenant: "default",
			namespace: `provider-evidence/${PROVIDER}`,
			scope: [],
			expiresAt: new Date(now() + RUN_MS).toISOString(),
		}),
		api: createFetchTransport({ fetchImpl: fetch }),
		site: createBoundedFetchTransport({ fetchImpl: fetch }),
		clock: now,
		newId: randomUUID,
		sleep: (ms) => delay(ms),
		unsupported: (detail) => new UnsupportedCheckError(detail),
	});

	let cleanup: LiveCleanupOutcome | undefined;
	const left = () =>
		cleanup !== undefined && cleanup.leaked.length > 0
			? [`Netlify site ${cleanup.leaked.join(", ")}: ${cleanup.detail}`]
			: [];
	try {
		const { artifact, reports } = await runLiveAnonymousConformance({
			...adapter,
			env: {
				...env,
				[LIVE_ENV_KEYS.enable]: "1",
				[LIVE_ENV_KEYS.providers]: PROVIDER,
				[LIVE_ENV_KEYS.credentialRef]: OWNER_TOKEN_REF,
				[LIVE_ENV_KEYS.providerDocsCheckedAt]: NETLIFY_EVIDENCE_CHECKED_AT,
			},
			ports: {
				...adapter.ports,
				cleanup: async (handles) => {
					cleanup = await adapter.ports.cleanup(handles);
					return cleanup;
				},
				now,
				newRunId: () => randomUUID().slice(0, 8),
				signer: {
					id: root.id,
					sign: (digest) =>
						`${SIGNATURE_PREFIX}${sign(null, Buffer.from(digest, "utf8"), key).toString("base64")}`,
				},
			},
		});
		const verdict = evaluateTrust(
			artifact.evidence,
			DEFAULT_TRUST_REQUIREMENT,
			now(),
			createTrustRootVerifier(roots),
			NETLIFY_ANONYMOUS_STATIC_SITE_CANDIDATE,
		);
		if (!verdict.selectable) {
			for (const report of reports)
				for (const { outcome, caseId, detail } of report.cases)
					if (outcome !== "pass") tell(`${caseId}: ${outcome} (${detail})`);
			return refuse(
				"HOBO_ATTEST_NOT_PROVEN",
				`the run did not prove every check, so nothing was published: ${verdict.reasons.map(({ detail }) => detail).join("; ")}`,
				left(),
			);
		}
		const directory = join(home, EVIDENCE_DIRECTORY);
		const file = join(directory, `${PROVIDER}-anonymous-static-site.json`);
		await mkdir(directory, { recursive: true });
		const pending = `${file}.${randomUUID()}.tmp`;
		await writeFile(pending, `${JSON.stringify(artifact, undefined, 2)}\n`);
		await rename(pending, file);
		return {
			ok: true,
			status: "attested",
			code: "HOBO_ATTEST_PUBLISHED",
			message: `hobo attest ${PROVIDER}: every check passed, both test sites are gone, and the signed evidence is in ${file}`,
			data: {
				command: "attest",
				providerId: PROVIDER,
				file,
				evidenceDigest: verdict.evidenceDigest ?? null,
			},
		};
	} catch (error) {
		if (error instanceof LiveRunRefusedError)
			return refuse(error.code, error.message, [error.remediation]);
		return refuse(
			"HOBO_ATTEST_RUN_FAILED",
			`the run stopped and nothing was published: ${error instanceof Error ? error.message : String(error)}`,
			left(),
		);
	}
}
