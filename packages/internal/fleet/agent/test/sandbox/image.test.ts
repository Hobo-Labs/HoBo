import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PathEscapeError } from "@hobo/core/contained-path";
import { afterAll, describe, expect, it } from "vitest";
import {
	applyWhiteouts,
	createRegistryImageStore,
	type LayerMember,
	parseImageReference,
	parseLayerListing,
	prepareLayer,
} from "../../src/sandbox/image.js";

const root = mkdtempSync(join(tmpdir(), "hobo-l38-image-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const digest = (bytes: Uint8Array) =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function layer(
	name: string,
	files: Readonly<Record<string, string | undefined>>,
): Uint8Array {
	const dir = join(root, `layer-${name}`);
	mkdirSync(dir, { recursive: true });
	for (const [path, content] of Object.entries(files)) {
		const target = join(dir, path);
		if (content === undefined) mkdirSync(target, { recursive: true });
		else {
			mkdirSync(join(target, ".."), { recursive: true });
			writeFileSync(target, content);
		}
	}
	const archive = join(root, `${name}.tar.gz`);
	execFileSync("tar", ["-czf", archive, "-C", dir, "."]);
	return new Uint8Array(readFileSync(archive));
}

type Registry = Readonly<{
	fetch: typeof fetch;
	requests: string[];
	indexDigest: string;
}>;

function registry(): Registry {
	const base = layer("base", {
		"bin/tool": "v1",
		"etc/config": "base",
		"opt/old/file": "old",
		"var/keep/a": "a",
	});
	const top = layer("top", {
		"bin/tool": "v2",
		"etc/.wh.config": "",
		"opt/.wh.old": "",
		"var/keep/.wh..wh..opq": "",
		"var/keep/b": "b",
	});
	const json = (
		value: Readonly<
			Record<
				string,
				| string
				| readonly Readonly<
						Record<string, string | Readonly<Record<string, string>>>
				  >[]
			>
		>,
	) => new TextEncoder().encode(JSON.stringify(value));
	const manifest = json({
		mediaType: "application/vnd.oci.image.manifest.v1+json",
		layers: [{ digest: digest(base) }, { digest: digest(top) }],
	});
	const index = json({
		mediaType: "application/vnd.oci.image.index.v1+json",
		manifests: [
			{
				digest: `sha256:${"0".repeat(64)}`,
				platform: { os: "linux", architecture: "s390x" },
			},
			{
				digest: digest(manifest),
				platform: { os: "linux", architecture: "amd64" },
			},
		],
	});
	const blobs = new Map<string, Uint8Array>([
		[`/v2/library/tool/manifests/1.0`, index],
		[`/v2/library/tool/manifests/${digest(index)}`, index],
		[`/v2/library/tool/manifests/${digest(manifest)}`, manifest],
		[`/v2/library/tool/blobs/${digest(base)}`, base],
		[`/v2/library/tool/blobs/${digest(top)}`, top],
	]);
	const requests: string[] = [];
	const fake = async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		requests.push(`${url.host}${url.pathname}`);
		if (url.host === "auth.example") {
			expect(url.searchParams.get("scope")).toBe(
				"repository:library/tool:pull",
			);
			return new Response(JSON.stringify({ token: "anon-token" }));
		}
		const headers = new Headers(init?.headers);
		if (headers.get("authorization") !== "Bearer anon-token")
			return new Response("", {
				status: 401,
				headers: {
					"www-authenticate":
						'Bearer realm="https://auth.example/token",service="registry.example"',
				},
			});
		const body = blobs.get(url.pathname);
		return body === undefined
			? new Response("", { status: 404 })
			: new Response(Buffer.from(body));
	};
	return { fetch: fake, requests, indexDigest: digest(index) };
}

describe("parseImageReference", () => {
	it.each([
		["busybox", "registry-1.docker.io", "library/busybox", "latest", undefined],
		[
			"docker.io/library/busybox:1.37",
			"registry-1.docker.io",
			"library/busybox",
			"1.37",
			undefined,
		],
		[
			`ghcr.io/hobo/runner:2@sha256:${"a".repeat(64)}`,
			"ghcr.io",
			"hobo/runner",
			"2",
			`sha256:${"a".repeat(64)}`,
		],
		["localhost:5000/tool", "localhost:5000", "tool", "latest", undefined],
		["hobo/runner", "registry-1.docker.io", "hobo/runner", "latest", undefined],
	])("%s", (image, registryHost, repository, tag, pinned) => {
		expect(parseImageReference(image)).toEqual({
			registry: registryHost,
			repository,
			tag,
			digest: pinned,
		});
	});

	it("refuses what is not a reference", () => {
		expect(parseImageReference("Not An Image")).toBeUndefined();
		expect(parseImageReference("busybox@sha256:short")).toBeUndefined();
	});
});

describe("createRegistryImageStore", () => {
	it("pulls this platform's manifest anonymously, applies layers with whiteouts, and caches by digest", async () => {
		const fake = registry();
		const store = createRegistryImageStore({
			cacheDir: join(root, "cache-1"),
			fetch: fake.fetch,
			architecture: "amd64",
		});
		const rootfs = await store.rootfs("registry.example/library/tool:1.0");
		expect(readFileSync(join(rootfs, "bin/tool"), "utf8")).toBe("v2");
		expect(existsSync(join(rootfs, "etc/config"))).toBe(false);
		expect(existsSync(join(rootfs, "etc/.wh.config"))).toBe(false);
		expect(existsSync(join(rootfs, "opt/old"))).toBe(false);
		expect(existsSync(join(rootfs, "var/keep/a"))).toBe(false);
		expect(readFileSync(join(rootfs, "var/keep/b"), "utf8")).toBe("b");
		expect(existsSync(join(rootfs, "var/keep/.wh..wh..opq"))).toBe(false);

		const again = createRegistryImageStore({
			cacheDir: join(root, "cache-1"),
			fetch: fake.fetch,
			architecture: "amd64",
		});
		const before = fake.requests.filter((path) =>
			path.includes("/blobs/"),
		).length;
		expect(await again.rootfs("registry.example/library/tool:1.0")).toBe(
			rootfs,
		);
		expect(
			fake.requests.filter((path) => path.includes("/blobs/")).length,
		).toBe(before);
	});

	it("checks a pinned digest against the manifest it fetched", async () => {
		const fake = registry();
		const store = createRegistryImageStore({
			cacheDir: join(root, "cache-2"),
			fetch: fake.fetch,
			architecture: "amd64",
		});
		await expect(
			store.rootfs(
				`registry.example/library/tool:1.0@sha256:${"b".repeat(64)}`,
			),
		).rejects.toThrow();
		await expect(
			store.rootfs(`registry.example/library/tool:1.0@${fake.indexDigest}`),
		).resolves.toContain("rootfs");
	});

	it("refuses a layer whose bytes do not match its digest", async () => {
		const fake = registry();
		const tampered: typeof fetch = async (input, init) => {
			const answer = await fake.fetch(input, init);
			return String(input).includes("/blobs/") && answer.ok
				? new Response(new TextEncoder().encode("tampered"))
				: answer;
		};
		const store = createRegistryImageStore({
			cacheDir: join(root, "cache-3"),
			fetch: tampered,
			architecture: "amd64",
		});
		await expect(
			store.rootfs("registry.example/library/tool:1.0"),
		).rejects.toThrow(/digest check/u);
		expect(existsSync(join(root, "cache-3", "rootfs"))).toBe(true);
	});

	it("pulls digest-checked content from the mirror when the registry rate-limits", async () => {
		const fake = registry();
		const rateLimited: typeof fetch = async (input, init) =>
			new URL(String(input)).host === "registry.example"
				? new Response("", { status: 429 })
				: fake.fetch(input, init);
		const store = createRegistryImageStore({
			cacheDir: join(root, "cache-5"),
			fetch: rateLimited,
			architecture: "amd64",
			mirrors: { "registry.example": "mirror.example" },
		});
		const rootfs = await store.rootfs(
			`registry.example/library/tool:1.0@${fake.indexDigest}`,
		);
		expect(readFileSync(join(rootfs, "bin/tool"), "utf8")).toBe("v2");
		expect(
			fake.requests.some((request) => request.startsWith("mirror.example/")),
		).toBe(true);
	});

	it("never takes an unpinned tag from the mirror", async () => {
		const fake = registry();
		const rateLimited: typeof fetch = async (input, init) =>
			new URL(String(input)).host === "registry.example"
				? new Response("", { status: 429 })
				: fake.fetch(input, init);
		const store = createRegistryImageStore({
			cacheDir: join(root, "cache-6"),
			fetch: rateLimited,
			architecture: "amd64",
			mirrors: { "registry.example": "mirror.example" },
		});
		await expect(
			store.rootfs("registry.example/library/tool:1.0"),
		).rejects.toThrow(/429/u);
		expect(fake.requests).toEqual([]);
	});

	it("refuses an image without a manifest for this platform", async () => {
		const store = createRegistryImageStore({
			cacheDir: join(root, "cache-4"),
			fetch: registry().fetch,
			architecture: "riscv64",
		});
		await expect(
			store.rootfs("registry.example/library/tool:1.0"),
		).rejects.toThrow(/linux\/riscv64/u);
	});
});

describe("prepareLayer", () => {
	const members = (...names: string[]): LayerMember[] =>
		names.map((name) => ({ name, hardlinkTarget: undefined }));

	function rootfsBesideVictim(name: string) {
		const base = join(root, `prepare-${name}`);
		const unpacked = join(base, "work", "rootfs");
		const victim = join(base, "victim");
		mkdirSync(join(unpacked, "usr", "lib"), { recursive: true });
		mkdirSync(victim, { recursive: true });
		writeFileSync(join(victim, "keep"), "host");
		writeFileSync(join(unpacked, "usr", "lib", "old"), "old");
		return { unpacked, victim };
	}

	it("clears an opaque directory inside the rootfs, also through an in-rootfs symlink", () => {
		const { unpacked } = rootfsBesideVictim("inside");
		symlinkSync("usr/lib", join(unpacked, "lib"));
		prepareLayer(unpacked, members("./", "./lib/", "./lib/.wh..wh..opq"));
		expect(existsSync(join(unpacked, "usr", "lib", "old"))).toBe(false);
		expect(existsSync(join(unpacked, "usr", "lib"))).toBe(true);
	});

	it.each([
		["a/../../../victim/.wh..wh..opq"],
		["../victim/keep"],
		["/etc/passwd"],
	])("refuses the member %s before touching the host", (member) => {
		const { unpacked, victim } = rootfsBesideVictim(
			`dotdot-${createHash("sha256").update(member).digest("hex").slice(0, 8)}`,
		);
		expect(() => prepareLayer(unpacked, members(member))).toThrow(
			PathEscapeError,
		);
		expect(readFileSync(join(victim, "keep"), "utf8")).toBe("host");
	});

	it.each([["x/.wh..wh..opq"], ["x/planted"]])(
		"refuses %s under an earlier layer's symlink out of the rootfs",
		(member) => {
			const { unpacked, victim } = rootfsBesideVictim(
				`symlink-${member.length}`,
			);
			symlinkSync(victim, join(unpacked, "x"));
			expect(() => prepareLayer(unpacked, members(member))).toThrow(
				expect.objectContaining({ reason: "symlink-escape" }),
			);
			expect(readFileSync(join(victim, "keep"), "utf8")).toBe("host");
		},
	);
	it("refuses a hardlink whose target passes through an earlier layer's symlink out of the rootfs", () => {
		const { unpacked, victim } = rootfsBesideVictim("hardlink");
		symlinkSync(victim, join(unpacked, "x"));
		expect(() =>
			prepareLayer(unpacked, [{ name: "shadow", hardlinkTarget: "x/keep" }]),
		).toThrow(expect.objectContaining({ reason: "symlink-escape" }));
	});

	it("reads hardlink targets and symlink names from a GNU tar listing", () => {
		expect(
			parseLayerListing(
				[
					"drwxr-xr-x root/root         0 2026-01-01 00:00 ./etc/",
					"lrwxrwxrwx root/root         0 2026-01-01 00:00 ./etc/localtime -> /usr/share/zoneinfo/UTC",
					"hrw-r--r-- root/root         0 2026-01-01 00:00 ./my file link to ./etc/passwd",
					"",
				].join("\n"),
			),
		).toEqual([
			{ name: "./etc/", hardlinkTarget: undefined },
			{ name: "./etc/localtime", hardlinkTarget: undefined },
			{ name: "./my file", hardlinkTarget: "./etc/passwd" },
		]);
	});
});

describe("applyWhiteouts", () => {
	it.each([[".wh."], [".wh.."], [".wh..."]])(
		"refuses the whiteout %s instead of deleting outside its directory",
		(whiteout) => {
			const base = join(root, `whiteout-${whiteout.length}`);
			const dir = join(base, "rootfs", "sub");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(base, "rootfs", "keep"), "keep");
			writeFileSync(join(dir, whiteout), "");
			expect(() => applyWhiteouts(dir)).toThrow(PathEscapeError);
			expect(readFileSync(join(base, "rootfs", "keep"), "utf8")).toBe("keep");
		},
	);
});
