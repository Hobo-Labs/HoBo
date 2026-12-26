#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { create } from "@bufbuild/protobuf";
import { z } from "zod";
import type { createProvenanceVerifier } from "#hobo/cd-core/provenance";
import { runnerImageReleaseTag } from "../ci/push-ci-runner-image-ghcr.mts";
import { ciRunnerImageVersion } from "../lib/ci-runner-contract.mts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const PACKAGE = "packages/internal/providers/ci/gh-actions";
export const CONTROLLER_ARTIFACT = "hobo-ci-worker-release";
export const CONTROLLER_INDEX = `index.${CONTROLLER_ARTIFACT}.json`;
export const CONTROLLER_BUNDLE = `${CONTROLLER_INDEX}.sigstore.json`;
export const CONTROLLER_BRANCH = "runner-controller-releases";
export const CONTROLLER_SETTING =
	"deploy/release/runner-controller-publication.json";
const VERSION = /^release-(?<publishedAt>[0-9]{14})-(?<image>v[0-9a-f]{12})$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const RAW_HOST = "https://raw.githubusercontent.com";

const Index = z
	.object({
		items: z.array(
			z
				.object({
					version: z.string().regex(VERSION),
					url: z.string().url(),
					digest: z.string().regex(DIGEST),
					size: z.number().int().positive(),
					mediaType: z.literal("text/javascript"),
				})
				.strict(),
		),
	})
	.strict();
export type ControllerIndex = z.infer<typeof Index>;
export type ControllerIndexEntry = ControllerIndex["items"][number];

type Env = Readonly<Record<string, string | undefined>>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const sha256 = (bytes: Uint8Array): string =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
export const releaseFile = (digest: string): string => `${digest.slice(7)}.mjs`;

export function parseControllerIndex(text: string): ControllerIndex {
	return Index.parse(JSON.parse(text));
}

const publishedAt = (version: string): number =>
	Number(VERSION.exec(version)?.groups?.publishedAt);
const imageOf = (version: string): string | undefined =>
	VERSION.exec(version)?.groups?.image;
const byPublication = (
	left: ControllerIndexEntry,
	right: ControllerIndexEntry,
): number => publishedAt(left.version) - publishedAt(right.version);

export function newestEntry(
	index: ControllerIndex,
): ControllerIndexEntry | undefined {
	return [...index.items].sort(byPublication).at(-1);
}

export function newestReleaseTag(tags: readonly string[]): string | undefined {
	return tags
		.filter((tag) => VERSION.test(tag))
		.sort((left, right) => publishedAt(left) - publishedAt(right))
		.at(-1);
}

function assertNewestRelease(version: string, tags: readonly string[]): void {
	const newest = newestReleaseTag(tags.filter((tag) => tag !== version));
	if (newest && publishedAt(newest) >= publishedAt(version))
		throw new Error(
			`GHCR already has ${newest}, so a runner fleet would never discover ${version}; run the release again`,
		);
}

export function controllerBaseUrl(repository: string): string {
	return `${RAW_HOST}/${repository}/${CONTROLLER_BRANCH}/`;
}

export function mergeControllerIndex(
	published: ControllerIndex,
	staged: ControllerIndexEntry,
): ControllerIndex | undefined {
	const latest = newestEntry(published);
	if (latest) {
		if (
			latest.digest === staged.digest &&
			imageOf(latest.version) === imageOf(staged.version)
		)
			return undefined;
		if (byPublication(latest, staged) >= 0)
			throw new Error(
				`${staged.version} is not newer than the published ${latest.version}`,
			);
	}
	return {
		items: [
			...published.items.filter((entry) => entry.digest !== staged.digest),
			staged,
		],
	};
}

export function readRelease(dir: string) {
	const index = parseControllerIndex(
		readFileSync(join(dir, CONTROLLER_INDEX), "utf8"),
	);
	const entry = newestEntry(index);
	if (!entry) throw new Error(`${CONTROLLER_INDEX} lists no release`);
	const bytes = readFileSync(join(dir, releaseFile(entry.digest)));
	const digest = sha256(bytes);
	if (digest !== entry.digest || bytes.byteLength !== entry.size)
		throw new Error(
			`the controller release is ${digest}, but ${CONTROLLER_INDEX} names ${entry.digest}`,
		);
	return { index, entry, bytes };
}

export function readStaged(dir: string, digest: string): Uint8Array {
	if (!DIGEST.test(digest)) throw new Error(`${digest} is not a sha256 digest`);
	const bytes = readFileSync(join(dir, releaseFile(digest)));
	if (sha256(bytes) !== digest)
		throw new Error(
			`the staged controller is ${sha256(bytes)}, not the built ${digest}`,
		);
	return bytes;
}

export type ControllerTrust = Readonly<{
	trustedRoot: Parameters<
		typeof createProvenanceVerifier
	>[0]["trustPolicy"][string];
	signer: string;
	builders: readonly string[];
}>;

export function releaseTrust(repository: string): ControllerTrust {
	const signer = `https://github.com/${repository}/.github/workflows/release-hobo.yml@refs/heads/main`;
	return { trustedRoot: "public-good-seed", signer, builders: [signer] };
}

const Envelope = z.object({ dsseEnvelope: z.object({ payload: z.string() }) });

export async function verifyControllerRelease(
	dir: string,
	trust: ControllerTrust,
	now: () => number = Date.now,
): Promise<ControllerIndexEntry> {
	const { entry, bytes } = readRelease(dir);
	const bundlePath = join(dir, CONTROLLER_BUNDLE);
	if (!existsSync(bundlePath))
		throw new Error("the controller release is unsigned; refusing it");
	const bundle = readFileSync(bundlePath);
	const [{ ArtifactRefSchema }, { createProvenanceVerifier: verifierFor }] =
		await Promise.all([
			import("#hobo/cd-core"),
			import("#hobo/cd-core/provenance"),
		]);
	const offline = () => {
		throw new Error("verifying a signature reads and writes nothing");
	};
	const verifier = verifierFor({
		store: {
			append: offline,
			read: offline,
			readAll: offline,
			commit: offline,
			subscribe: offline,
			snapshot: offline,
		},
		tenant: "hobo",
		now,
		http: offline,
		trustPolicy: {
			signerIdentities: [trust.signer],
			builderIds: [...trust.builders],
			sigstore: {
				trustedRoot: trust.trustedRoot,
				issuers: [GITHUB_ISSUER],
			},
		},
	});
	const index = readFileSync(join(dir, CONTROLLER_INDEX));
	const verdict = await verifier.verify(
		{
			statement: Buffer.from(
				Envelope.parse(JSON.parse(bundle.toString("utf8"))).dsseEnvelope
					.payload,
				"base64",
			),
			bundle,
			subjects: [
				create(ArtifactRefSchema, {
					name: releaseFile(entry.digest),
					digest: sha256(bytes),
				}),
				create(ArtifactRefSchema, {
					name: CONTROLLER_INDEX,
					digest: sha256(index),
				}),
			],
			trustedBuilderIds: [...trust.builders],
			trustedSignerIdentities: [trust.signer],
		},
		{ tenant: "hobo", principal: { kind: "service", id: "release" }, now },
	);
	if (!verdict.ok)
		throw new Error(
			`the controller release signature is refused: ${verdict.reasons.map((reason) => `${reason.code}: ${reason.message}`).join("; ")}`,
		);
	return entry;
}

export function stageController(
	input: Readonly<{ root: string; out: string }>,
): string {
	const built = mkdtempSync(join(tmpdir(), "hobo-controller-build-"));
	try {
		const run = spawnSync(
			process.execPath,
			[
				resolve(input.root, PACKAGE, "scripts/build-controller-release.mts"),
				`--out=${built}`,
			],
			{ cwd: input.root, stdio: "inherit" },
		);
		if (run.status !== 0)
			throw new Error("the controller release build failed");
		const [file, ...others] = readdirSync(built).filter((name) =>
			name.endsWith(".mjs"),
		);
		if (!file || others.length > 0)
			throw new Error("the build did not make exactly one controller");
		const digest = `sha256:${file.slice(0, -4)}`;
		const bytes = readStaged(built, digest);
		rmSync(input.out, { recursive: true, force: true });
		mkdirSync(input.out, { recursive: true });
		writeFileSync(join(input.out, file), bytes);
		return digest;
	} finally {
		rmSync(built, { recursive: true, force: true });
	}
}

export function selfCheckController(
	input: Readonly<{ dir: string; digest: string; checkout: string }>,
): void {
	readStaged(input.dir, input.digest);
	const home = mkdtempSync(join(tmpdir(), "hobo-controller-check-"));
	try {
		const run = spawnSync(
			process.execPath,
			[resolve(input.dir, releaseFile(input.digest)), "--self-check"],
			{
				cwd: home,
				env: {
					PATH: process.env.PATH,
					HOME: home,
					HOBO_CI_DEPS_ROOT: resolve(input.checkout),
				},
				encoding: "utf8",
				timeout: 120_000,
			},
		);
		if (run.status !== 0)
			throw new Error(
				`the controller release does not start: ${run.stderr || (run.error?.message ?? "no output")}`,
			);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

export type ReleaseRemote = Readonly<{ url: string; env?: Env }>;

export function githubRemote(repository: string, token: string): ReleaseRemote {
	return {
		url: `https://github.com/${repository}.git`,
		env: {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
			GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
		},
	};
}

function openBranch(remote: ReleaseRemote) {
	const dir = mkdtempSync(join(tmpdir(), "hobo-controller-branch-"));
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
	);
	const git = (
		args: readonly string[],
		options: Readonly<{ input?: string; env?: Env }> = {},
	): string => {
		const run = spawnSync("git", [...args], {
			cwd: dir,
			encoding: "utf8",
			env: {
				...inherited,
				GIT_TERMINAL_PROMPT: "0",
				...remote.env,
				...options.env,
			},
			input: options.input,
			maxBuffer: 64 * 1024 * 1024,
		});
		if (run.status !== 0)
			throw new Error(`git ${args[0]} failed: ${run.stderr || run.stdout}`);
		return run.stdout;
	};
	git(["init", "--quiet", "--bare"]);
	git(["remote", "add", "origin", remote.url]);
	const ref = `refs/heads/${CONTROLLER_BRANCH}`;
	const listed = git(["ls-remote", "origin", ref]).trim();
	const head = listed === "" ? undefined : listed.split(/\s/u)[0];
	if (head)
		git(["fetch", "--quiet", "--depth=1", "--filter=blob:none", "origin", ref]);
	return {
		git,
		head,
		ref,
		index(): ControllerIndex {
			return head
				? parseControllerIndex(git(["show", `${head}:${CONTROLLER_INDEX}`]))
				: { items: [] };
		},
		close: () => rmSync(dir, { recursive: true, force: true }),
	};
}

export function prepareControllerRelease(
	input: Readonly<{
		staged: string;
		digest: string;
		imageVersion: string;
		repository: string;
		releaseTags: readonly string[];
		now: Date;
		out: string;
		remote: ReleaseRemote;
	}>,
): ControllerIndexEntry | undefined {
	const bytes = readStaged(input.staged, input.digest);
	const entry: ControllerIndexEntry = {
		version: runnerImageReleaseTag(input.imageVersion, input.now),
		url: `${controllerBaseUrl(input.repository)}${releaseFile(input.digest)}`,
		digest: input.digest,
		size: bytes.byteLength,
		mediaType: "text/javascript",
	};
	const branch = openBranch(input.remote);
	try {
		const index = mergeControllerIndex(branch.index(), entry);
		if (!index) return undefined;
		assertNewestRelease(entry.version, input.releaseTags);
		rmSync(input.out, { recursive: true, force: true });
		mkdirSync(input.out, { recursive: true });
		writeFileSync(join(input.out, releaseFile(entry.digest)), bytes);
		writeFileSync(
			join(input.out, CONTROLLER_INDEX),
			`${JSON.stringify(index, null, 2)}\n`,
		);
		return entry;
	} finally {
		branch.close();
	}
}

export function pushControllerRelease(
	input: Readonly<{ dir: string; remote: ReleaseRemote }>,
): string {
	const { entry, index } = readRelease(input.dir);
	const branch = openBranch(input.remote);
	try {
		const merged = mergeControllerIndex(branch.index(), entry);
		if (!merged || JSON.stringify(merged) !== JSON.stringify(index))
			throw new Error(
				`${CONTROLLER_BRANCH} changed since this release was signed; run the release again`,
			);
		const { git, head, ref } = branch;
		if (head) git(["read-tree", head]);
		const signature = readFileSync(join(input.dir, CONTROLLER_BUNDLE));
		const files: readonly (readonly [string, string])[] = [
			[releaseFile(entry.digest), releaseFile(entry.digest)],
			[CONTROLLER_INDEX, CONTROLLER_INDEX],
			[CONTROLLER_BUNDLE, CONTROLLER_BUNDLE],
			[
				`${entry.version}.${sha256(signature).slice(7, 19)}.sigstore.json`,
				CONTROLLER_BUNDLE,
			],
		];
		for (const [name, file] of files) {
			const blob = git(["hash-object", "-w", resolve(input.dir, file)]).trim();
			git(["update-index", "--add", "--cacheinfo", `100644,${blob},${name}`]);
		}
		const tree = git(["write-tree", "--missing-ok"]).trim();
		const identity = {
			GIT_AUTHOR_NAME: "github-actions[bot]",
			GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
			GIT_COMMITTER_NAME: "github-actions[bot]",
			GIT_COMMITTER_EMAIL:
				"41898282+github-actions[bot]@users.noreply.github.com",
		};
		const commit = git(
			["commit-tree", tree, ...(head ? ["-p", head] : []), "-F", "-"],
			{ input: `Release ${entry.version}\n`, env: identity },
		).trim();
		git(["push", "--quiet", "origin", `${commit}:${ref}`]);
		return commit;
	} finally {
		branch.close();
	}
}

const MANIFESTS = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const MAX_TAG_PAGES = 100;

export type WorkerRegistry = Readonly<{
	releaseTags(): Promise<readonly string[]>;
	tag(image: string, tag: string): Promise<void>;
}>;

export async function openWorkerRegistry(
	input: Readonly<{ repository: string; token: string; fetch: Fetch }>,
): Promise<WorkerRegistry> {
	const name = `${input.repository.toLowerCase()}/hobo-ci-worker`;
	const answered = await input.fetch(
		`https://ghcr.io/token?service=ghcr.io&scope=${encodeURIComponent(`repository:${name}:pull,push`)}`,
		{
			headers: {
				authorization: `Basic ${Buffer.from(`github-actions:${input.token}`).toString("base64")}`,
			},
		},
	);
	if (!answered.ok)
		throw new Error(`GHCR refused a push token (HTTP ${answered.status})`);
	const { token } = z
		.object({ token: z.string().min(1) })
		.parse(await answered.json());
	const authorization = `Bearer ${token}`;
	const base = `https://ghcr.io/v2/${name}/`;
	const manifests = `${base}manifests/`;

	async function releaseTags(): Promise<readonly string[]> {
		const tags: string[] = [];
		let next = `${base}tags/list?n=1000`;
		for (let page = 0; page < MAX_TAG_PAGES; page += 1) {
			const response = await input.fetch(next, { headers: { authorization } });
			if (!response.ok)
				throw new Error(`GHCR did not list tags (HTTP ${response.status})`);
			const listed = z
				.object({ tags: z.array(z.string()).nullable() })
				.parse(await response.json());
			tags.push(...(listed.tags ?? []).filter((tag) => VERSION.test(tag)));
			const link = /<(?<url>[^>]+)>;\s*rel="?next"?/u.exec(
				response.headers.get("link") ?? "",
			)?.groups?.url;
			if (!link) return tags;
			next = new URL(link, next).href;
			if (!next.startsWith(`${base}tags/list?`))
				throw new Error("GHCR continued its tag list at another address");
		}
		throw new Error(`GHCR lists more than ${MAX_TAG_PAGES} pages of tags`);
	}

	return {
		releaseTags,
		async tag(image, tag) {
			const [reference, digest = ""] = image.split("@");
			if (reference !== `ghcr.io/${name}` || !DIGEST.test(digest))
				throw new Error(`${image} is not a digest of ghcr.io/${name}`);
			const read = await input.fetch(`${manifests}${digest}`, {
				headers: { authorization, accept: MANIFESTS },
			});
			if (!read.ok)
				throw new Error(`GHCR has no ${image} (HTTP ${read.status})`);
			const body = new Uint8Array(await read.arrayBuffer());
			const type = read.headers.get("content-type");
			if (sha256(body) !== digest || !type)
				throw new Error(`GHCR served other bytes for ${image}`);
			assertNewestRelease(tag, await releaseTags());
			const put = await input.fetch(`${manifests}${tag}`, {
				method: "PUT",
				headers: { authorization, "content-type": type },
				body,
			});
			if (!put.ok)
				throw new Error(`GHCR refused the tag ${tag} (HTTP ${put.status})`);
			const tagged = await input.fetch(`${manifests}${tag}`, {
				headers: { authorization, accept: MANIFESTS },
			});
			if (
				!tagged.ok ||
				sha256(new Uint8Array(await tagged.arrayBuffer())) !== digest
			)
				throw new Error(`GHCR does not serve ${digest} as ${tag}`);
			assertNewestRelease(tag, await releaseTags());
		},
	};
}

export async function assertPubliclyReadable(
	input: Readonly<{ repository: string; revision: string; fetch: Fetch }>,
): Promise<void> {
	const response = await input.fetch(
		`${RAW_HOST}/${input.repository}/${input.revision}/package.json`,
		{ redirect: "error" },
	);
	if (!response.ok)
		throw new Error(
			`${input.repository} is not readable without a credential (HTTP ${response.status}); a runner host could not fetch a release from it`,
		);
}

export async function readBackControllerRelease(
	input: Readonly<{
		dir: string;
		repository: string;
		commit: string;
		fetch: Fetch;
		attempts?: number;
		wait?: (ms: number) => Promise<void>;
	}>,
): Promise<void> {
	const { entry } = readRelease(input.dir);
	const wait =
		input.wait ??
		((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
	const attempts = input.attempts ?? 6;
	const targets: readonly (readonly [string, string])[] = [
		[entry.url, releaseFile(entry.digest)],
		[
			`${RAW_HOST}/${input.repository}/${input.commit}/${CONTROLLER_INDEX}`,
			CONTROLLER_INDEX,
		],
	];
	for (const [url, file] of targets) {
		const expected = sha256(readFileSync(join(input.dir, file)));
		let seen = "";
		for (let attempt = 1; attempt <= attempts; attempt += 1) {
			const response = await input.fetch(url, { redirect: "error" });
			seen = response.ok
				? sha256(new Uint8Array(await response.arrayBuffer()))
				: `HTTP ${response.status}`;
			if (seen === expected) break;
			if (attempt < attempts) await wait(10_000);
		}
		if (seen !== expected)
			throw new Error(`${url} answers ${seen}, not ${expected}`);
	}
}

export function assertPublicationOn(root: string): void {
	const setting = readFileSync(join(root, CONTROLLER_SETTING), "utf8");
	if (setting.replace(/\s/gu, "") !== '{"publish":true}')
		throw new Error(`${CONTROLLER_SETTING} does not say {"publish": true}`);
}

function required(value: string | undefined, name: string): string {
	const text = value?.trim();
	if (!text) throw new Error(`${name} is required`);
	return text;
}

export async function main(argv: readonly string[], env: Env): Promise<void> {
	const { positionals, values } = parseArgs({
		args: [...argv],
		allowPositionals: true,
		options: {
			staged: { type: "string" },
			release: { type: "string" },
			digest: { type: "string" },
			bundle: { type: "string" },
			image: { type: "string" },
			"github-output": { type: "string" },
		},
	});
	const output = (line: string) => {
		console.log(line);
		if (values["github-output"])
			appendFileSync(values["github-output"], `${line}\n`);
	};
	const command = positionals[0];
	if (command === "stage") {
		const digest = stageController({
			root: ROOT,
			out: resolve(required(values.staged, "--staged")),
		});
		output(`digest=${digest}`);
		return;
	}
	if (command === "check") {
		selfCheckController({
			dir: resolve(required(values.staged, "--staged")),
			digest: required(values.digest, "--digest"),
			checkout: ROOT,
		});
		console.log(`started ${values.digest}`);
		return;
	}
	const repository = required(env.GITHUB_REPOSITORY, "GITHUB_REPOSITORY");
	const release = resolve(required(values.release, "--release"));
	if (command === "verify") {
		copyFileSync(
			required(values.bundle, "--bundle"),
			join(release, CONTROLLER_BUNDLE),
		);
		const entry = await verifyControllerRelease(
			release,
			releaseTrust(repository),
		);
		console.log(`verified ${entry.version} ${entry.digest}`);
		return;
	}
	if (command !== "prepare" && command !== "publish")
		throw new Error("expected stage, check, prepare, verify or publish");
	assertPublicationOn(ROOT);
	const token = required(env.GITHUB_TOKEN, "GITHUB_TOKEN");
	const remote = githubRemote(repository, token);
	if (command === "prepare") {
		await assertPubliclyReadable({
			repository,
			revision: required(env.GITHUB_SHA, "GITHUB_SHA"),
			fetch,
		});
		const registry = await openWorkerRegistry({ repository, token, fetch });
		const prepared = prepareControllerRelease({
			staged: resolve(required(values.staged, "--staged")),
			digest: required(values.digest, "--digest"),
			imageVersion: ciRunnerImageVersion(ROOT),
			repository,
			releaseTags: await registry.releaseTags(),
			now: new Date(),
			out: release,
			remote,
		});
		output(`publish=${prepared !== undefined}`);
		if (prepared) output(`file=${releaseFile(prepared.digest)}`);
		return;
	}
	const entry = await verifyControllerRelease(
		release,
		releaseTrust(repository),
	);
	const registry = await openWorkerRegistry({ repository, token, fetch });
	await registry.tag(required(values.image, "--image"), entry.version);
	const commit = pushControllerRelease({ dir: release, remote });
	await readBackControllerRelease({ dir: release, repository, commit, fetch });
	console.log(`published ${entry.version} ${entry.digest}`);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		await main(process.argv.slice(2), process.env);
	} catch (error) {
		console.error(
			`::error::${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
}
