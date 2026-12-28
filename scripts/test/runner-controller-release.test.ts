import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	releaseFile,
	selfCheckController,
} from "../release/runner-controller-build.mts";
import {
	assertPublicationOn,
	assertPubliclyReadable,
	CONTROLLER_BRANCH,
	CONTROLLER_BUNDLE,
	CONTROLLER_INDEX,
	CONTROLLER_SETTING,
	type ControllerTrust,
	openWorkerRegistry,
	prepareControllerRelease,
	pushControllerRelease,
	readBackControllerRelease,
	releaseTrust,
	verifyControllerRelease,
} from "../release/runner-controller-release.mts";

const root = join(import.meta.dirname, "../..");
const workflow = readFileSync(
	join(root, ".github/workflows/release-hobo.yml"),
	"utf8",
);
const REPOSITORY = "Hobo-Labs/HoBo";
const dirs: string[] = [];
function temp(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-controller-release-test-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function job(id: string): string {
	const start = workflow.indexOf(`\n  ${id}:\n`);
	assert.notEqual(start, -1, `release-hobo.yml has no ${id} job`);
	const rest = workflow.slice(start + 1);
	const next = rest.slice(1).search(/\n {2}[a-z0-9_-]+:\n/u);
	return next === -1 ? rest : rest.slice(0, next + 1);
}

function condition(id: string): string | undefined {
	return /\n {4}if: >-\n((?: {6}.*\n)+)/u
		.exec(job(id))?.[1]
		?.replace(/\s+/gu, " ")
		.trim();
}

describe("the runner controller publication switch", () => {
	test("is off, and the script refuses to publish while it is", () => {
		assert.deepEqual(
			JSON.parse(readFileSync(join(root, CONTROLLER_SETTING), "utf8")),
			{ publish: false },
		);
		assert.throws(() => assertPublicationOn(root), /does not say/u);
	});

	test("accepts only the literal true or false and stops the release otherwise", () => {
		const script =
			/\n {8}id: runner-controller\n(?: {8}if: .*\n)? {8}run: \|\n((?: {10}.*\n)+)/u.exec(
				job("release-main-train-gate"),
			)?.[1] ?? "";
		assert.ok(script);
		for (const [text, status, output] of [
			['{"publish": true}\n', 0, "runner_controller_publish=true\n"],
			['{"publish": false}\n', 0, "runner_controller_publish=false\n"],
			['{"publish": "true"}\n', 1, ""],
			['{"publish": true, "x": 1}\n', 1, ""],
			["", 1, ""],
		] as const) {
			const cwd = temp();
			mkdirSync(join(cwd, "scripts/release"), { recursive: true });
			writeFileSync(join(cwd, CONTROLLER_SETTING), text);
			writeFileSync(join(cwd, "output"), "");
			const run = spawnSync("bash", ["-e", "-c", script], {
				cwd,
				env: { PATH: "/usr/bin:/bin", GITHUB_OUTPUT: join(cwd, "output") },
			});
			assert.equal(run.status, status, text);
			assert.equal(readFileSync(join(cwd, "output"), "utf8"), output, text);
		}
	});

	test("gates the only job that signs or publishes a controller", () => {
		assert.equal(
			condition("relay-release-runner-controller"),
			[
				"!cancelled() &&",
				"needs.route.result == 'success' &&",
				"needs.release-main-train-gate.result == 'success' &&",
				"needs.release-main-train-gate.outputs.runner_controller_publish == 'true' &&",
				"needs.release-main-train-gate.outputs.run == 'true' &&",
				"needs.release-qualify.result == 'success' &&",
				"needs.release-toolchain-image.result == 'success' &&",
				"needs.release-runner-controller-build.result == 'success'",
			].join(" "),
		);
		const publish = job("release-runner-controller");
		assert.match(
			publish,
			/\n {4}if: \$\{\{ !cancelled\(\) && needs\.relay-release-runner-controller\.result == 'success' \}\}\n/u,
		);
		assert.match(publish, /\n {4}environment: release\n/u);
		const steps = ["prepare", "attest-build-provenance@", "verify", "publish"];
		const at = steps.map((step) =>
			publish.indexOf(
				step.includes("@") ? step : `runner-controller-release.mts ${step}`,
			),
		);
		assert.ok(at.every((index) => index > 0));
		assert.deepEqual(
			at,
			[...at].sort((a, b) => a - b),
		);
	});

	test("builds and starts the controller on GitHub-hosted compute that can write and sign nothing", () => {
		assert.match(
			job("relay-release-runner-controller-build"),
			/\n {4}with:\n {6}github: ubuntu-latest\n/u,
		);
		const build = job("release-runner-controller-build");
		assert.match(build, /\n {4}permissions:\n {6}contents: read\n {4}\w/u);
		assert.doesNotMatch(build, /secrets\.|github\.token|attest/u);
		const steps = ["mts stage", "upload-artifact@", "mts check"].map((step) =>
			build.indexOf(step),
		);
		assert.ok(steps.every((index) => index > 0));
		assert.deepEqual(
			steps,
			[...steps].sort((a, b) => a - b),
		);
		assert.doesNotMatch(
			job("release-runner-controller"),
			/mts check|self-check/u,
		);
		const guard =
			/\n {8}run: \|\n((?: {10}.*\n)+)/u.exec(
				build.slice(build.indexOf("GitHub-hosted compute and starts")),
			)?.[1] ?? "";
		const run = spawnSync("bash", ["-c", guard], {
			env: { PATH: "/usr/bin:/bin", RUNNER_ENVIRONMENT: "self-hosted" },
			encoding: "utf8",
		});
		assert.equal(run.status, 1);
		assert.match(run.stdout, /self-hosted runner is not signed/u);
	});
});

const IMAGE = "v0123456789ab";
const OTHER_IMAGE = "vba9876543210";
const DAY1 = new Date("2026-12-26T03:17:00Z");
const DAY2 = new Date("2026-12-27T03:17:00Z");
const V1 = `release-20261226031700-${IMAGE}`;
const V2 = `release-20261227031700-${IMAGE}`;

function built(body: string) {
	const dir = temp();
	const bytes = Buffer.from(body);
	const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
	writeFileSync(join(dir, releaseFile(digest)), bytes);
	return { dir, digest };
}

function bareRemote() {
	const url = temp();
	assert.equal(spawnSync("git", ["init", "-q", "--bare", url]).status, 0);
	return { url };
}

function show(url: string, path: string): Buffer {
	return spawnSync("git", ["show", `${CONTROLLER_BRANCH}:${path}`], {
		cwd: url,
	}).stdout;
}

function prepare(
	remote: { url: string },
	body: string,
	now: Date,
	options: { imageVersion?: string; releaseTags?: string[] } = {},
) {
	const out = join(temp(), "release");
	const { dir, digest } = built(body);
	const entry = prepareControllerRelease({
		staged: dir,
		digest,
		imageVersion: options.imageVersion ?? IMAGE,
		repository: REPOSITORY,
		releaseTags: options.releaseTags ?? [],
		now,
		out,
		remote,
	});
	return entry && { entry, out };
}

function publishTo(...input: Parameters<typeof prepare>) {
	const prepared = prepare(...input);
	if (!prepared) return undefined;
	const [remote] = input;
	writeFileSync(join(prepared.out, CONTROLLER_BUNDLE), "{}");
	return {
		...prepared,
		commit: pushControllerRelease({ dir: prepared.out, remote }),
	};
}

type RegistryHooks = { beforePut?: () => void; afterPut?: () => void };

function ghcr(existing: readonly string[] = [], pageSize = 1000) {
	const manifest = '{"schemaVersion":2}';
	const digest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
	const manifests = new Map([
		[digest, manifest],
		...existing.map((tag) => [tag, "{}"] as const),
	]);
	const hooks: RegistryHooks = {};
	const fetch = async (url: string, init?: RequestInit) => {
		const { pathname, searchParams } = new URL(url);
		if (pathname === "/token") return Response.json({ token: "push" });
		if (pathname.endsWith("/tags/list")) {
			const tags = [...manifests.keys()].filter((key) => key !== digest);
			const from = Number(searchParams.get("last") ?? 0);
			const more = from + pageSize < tags.length;
			return Response.json(
				{ tags: tags.slice(from, from + pageSize) },
				more
					? {
							headers: {
								link: `<${pathname}?n=${pageSize}&last=${from + pageSize}>; rel="next"`,
							},
						}
					: {},
			);
		}
		const reference = pathname.split("/").at(-1) ?? "";
		if (init?.method === "PUT") {
			manifests.set(
				reference,
				new TextDecoder().decode(init.body as Uint8Array),
			);
			hooks.afterPut?.();
			return new Response(null, { status: 201 });
		}
		if (reference === digest) hooks.beforePut?.();
		const body = manifests.get(reference);
		return body === undefined
			? new Response("", { status: 404 })
			: new Response(body, {
					headers: {
						"content-type": "application/vnd.oci.image.manifest.v1+json",
					},
				});
	};
	return {
		manifests,
		hooks,
		image: `ghcr.io/hobo-labs/hobo/hobo-ci-worker@${digest}`,
		manifest,
		open: () =>
			openWorkerRegistry({ repository: REPOSITORY, token: "t", fetch }),
	};
}

function release(body: string): string {
	const prepared = prepare(bareRemote(), body, DAY1);
	assert.ok(prepared);
	return prepared.out;
}

describe("the published controller releases", () => {
	test("append a changed controller or image and skip an unchanged one", () => {
		const remote = bareRemote();
		const first = publishTo(remote, "one", DAY1);
		assert.ok(first);
		assert.equal(first.entry.version, V1);
		assert.equal(publishTo(remote, "one", DAY2), undefined);
		const second = publishTo(remote, "two", DAY2);
		assert.ok(second);
		assert.equal(
			show(remote.url, releaseFile(first.entry.digest)).toString(),
			"one",
		);
		assert.equal(
			show(remote.url, releaseFile(second.entry.digest)).toString(),
			"two",
		);
		const versions = () =>
			JSON.parse(show(remote.url, CONTROLLER_INDEX).toString()).items.map(
				(item: { version: string }) => item.version,
			);
		assert.deepEqual(versions(), [V1, V2]);
		assert.throws(() => publishTo(remote, "three", DAY1), /not newer/u);
		assert.throws(
			() => pushControllerRelease({ dir: first.out, remote }),
			/not newer|changed since/u,
		);
		const other = bareRemote();
		publishTo(other, "one", DAY1);
		assert.ok(publishTo(other, "one", DAY2, { imageVersion: OTHER_IMAGE }));
	});

	test("must start on their own before they are signed", () => {
		const checkout = temp();
		const starts = built(
			`process.exit(process.argv[2] === "--self-check" && process.env.HOBO_CI_DEPS_ROOT === ${JSON.stringify(checkout)} && !process.env.GITHUB_TOKEN ? 0 : 1);`,
		);
		selfCheckController({ ...starts, checkout });
		assert.throws(
			() =>
				selfCheckController({
					...built('throw new Error("missing policy");'),
					checkout,
				}),
			/does not start: [\s\S]*missing policy/u,
		);
		writeFileSync(join(starts.dir, releaseFile(starts.digest)), "");
		assert.throws(
			() => selfCheckController({ ...starts, checkout }),
			/not the built/u,
		);
	});

	test("are read back by their bytes, and an unreadable repository is refused", async () => {
		const remote = bareRemote();
		const done = publishTo(remote, "one", DAY1);
		assert.ok(done);
		const served = (broken: boolean) => async (url: string) =>
			new Response(
				broken
					? "other"
					: new Uint8Array(show(remote.url, url.split("/").at(-1) ?? "")),
			);
		const input = {
			dir: done.out,
			repository: REPOSITORY,
			commit: done.commit,
			attempts: 2,
			wait: async () => {},
		};
		await readBackControllerRelease({ ...input, fetch: served(false) });
		await assert.rejects(
			readBackControllerRelease({ ...input, fetch: served(true) }),
			/answers sha256/u,
		);
		await assert.rejects(
			assertPubliclyReadable({
				repository: REPOSITORY,
				revision: "main",
				fetch: async () => new Response("", { status: 404 }),
			}),
			/not readable without a credential/u,
		);
	});

	test("share their version tag with the worker image digest", async () => {
		const registry = ghcr([V1, "latest"]);
		await (await registry.open()).tag(registry.image, V2);
		assert.equal(registry.manifests.get(V2), registry.manifest);
		await assert.rejects(
			(await registry.open()).tag(
				"ghcr.io/hobo-labs/hobo/hobo-ci-worker:latest",
				V2,
			),
			/is not a digest/u,
		);
	});

	test("take a version newer than every image release tag, however long the train waited", async () => {
		const between = `release-20261226050000-${OTHER_IMAGE}`;
		const registry = ghcr([V1, "latest", between], 1);
		const releaseTags = [...(await (await registry.open()).releaseTags())];
		assert.deepEqual(releaseTags, [V1, between]);
		assert.throws(
			() =>
				prepare(bareRemote(), "one", new Date("2026-12-26T04:00:00Z"), {
					releaseTags,
				}),
			/already has release-20261226050000/u,
		);
		const prepared = prepare(bareRemote(), "one", DAY2, { releaseTags });
		assert.equal(prepared?.entry.version, V2);
	});

	test("are refused when an image release overtakes them before or while they are tagged", async () => {
		const overtaking = `release-20261227031701-${OTHER_IMAGE}`;
		const before = ghcr([V1]);
		before.hooks.beforePut = () => before.manifests.set(overtaking, "{}");
		await assert.rejects(
			(await before.open()).tag(before.image, V2),
			/never discover/u,
		);
		assert.equal(before.manifests.has(V2), false);
		const during = ghcr([V1]);
		during.hooks.afterPut = () => during.manifests.set(overtaking, "{}");
		await assert.rejects(
			(await during.open()).tag(during.image, V2),
			/never discover/u,
		);
	});
});

const sigstoreBuilt = existsSync(
	join(root, "packages/internal/cd/core/dist/testing/sigstore.js"),
);
describe.skipIf(!sigstoreBuilt)("a controller release signature", () => {
	async function signed(
		dir: string,
		options: { signer?: string; subjects?: "index-only" } = {},
	): Promise<ControllerTrust> {
		const sigstore = await import("#hobo/cd-core/testing/sigstore");
		const trustRoot = sigstore.createTestTrustRoot();
		const trust = {
			...releaseTrust(REPOSITORY),
			trustedRoot: trustRoot.trustedRoot,
		};
		const sha = (file: string) =>
			createHash("sha256")
				.update(readFileSync(join(dir, file)))
				.digest("hex");
		const [item] = JSON.parse(
			readFileSync(join(dir, CONTROLLER_INDEX), "utf8"),
		).items;
		const files = [
			CONTROLLER_INDEX,
			...(options.subjects ? [] : [releaseFile(item.digest)]),
		];
		const statement = Buffer.from(
			sigstore
				.actionsAttestStatement(
					files.map((name) => ({ name, sha256: sha(name) })),
				)
				.toString()
				.replace(sigstore.GITHUB_BUILDER, trust.signer),
		);
		writeFileSync(
			join(dir, CONTROLLER_BUNDLE),
			JSON.stringify(
				sigstore.actionsAttestBundle(trustRoot, {
					statement,
					signedAtMs: Date.now(),
					san: options.signer ?? trust.signer,
				}),
			),
		);
		return trust;
	}

	test("covers the release and its index, from this workflow on main only", async () => {
		const dir = release("one");
		const trust = await signed(dir);
		assert.equal((await verifyControllerRelease(dir, trust)).version, V1);

		const index = readFileSync(join(dir, CONTROLLER_INDEX), "utf8");
		writeFileSync(join(dir, CONTROLLER_INDEX), `${index}\n`);
		await assert.rejects(
			verifyControllerRelease(dir, trust),
			/subject-mismatch/u,
		);
		writeFileSync(join(dir, CONTROLLER_INDEX), index);
		const [item] = JSON.parse(index).items;
		writeFileSync(join(dir, releaseFile(item.digest)), "two");
		await assert.rejects(verifyControllerRelease(dir, trust), /names sha256/u);

		const partial = release("one");
		await assert.rejects(
			verifyControllerRelease(
				partial,
				await signed(partial, { subjects: "index-only" }),
			),
			/subject-mismatch/u,
		);
		const branch = release("one");
		await assert.rejects(
			verifyControllerRelease(
				branch,
				await signed(branch, {
					signer: trust.signer.replace("refs/heads/main", "refs/heads/other"),
				}),
			),
			/signer-untrusted/u,
		);
		const stranger = release("one");
		await signed(stranger);
		await assert.rejects(
			verifyControllerRelease(stranger, trust),
			/signature-invalid/u,
		);
		await assert.rejects(
			verifyControllerRelease(release("one"), trust),
			/unsigned/u,
		);
	});
});
