import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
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
import { build, type Plugin } from "esbuild";
import { nodRevision as revision } from "../src/lib/examples/browser/nod/data-path.ts";
import {
	imagePartName,
	splitImage,
} from "../src/lib/examples/browser/nod/image.ts";
import { harnesses } from "../src/lib/examples/browser/nod/models.ts";
import { retryDownload } from "./retry-download.mts";

const pnpm = "pnpm@10.34.5";
const distro = {
	url: "https://github.com/pithings/unkernel/releases/download/v0.3.0-261211-8c60aa6/debian.erofs",
	sha256: "15c80aff5089bf6cbcd82964bcecafa1bea5086aa526170bcbd4974b947cdf78",
};
const fxAddon = {
	url: "https://registry.npmjs.org/@libfx/libfx-linux-arm64-gnu/-/libfx-linux-arm64-gnu-0.0.16.tgz",
	sha256: "9199e4eea6a088214555736fd15aebf6c8b356c1ff8235bc114461cec557dc6d",
};
const site = resolve(import.meta.dirname, "..");
const out = join(site, "public/examples/browser/nod");
const cache = join(site, "node_modules/.cache/hobo-nod");
const recipe = [
	"src/lib/examples/browser/nod/ingress.mts",
	"../../packages/internal/core/kernel/src/loopback.ts",
	"src/lib/examples/browser/nod/owner.md",
	"scripts/nod-assets.mts",
];
const sha256 = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");
mkdirSync(out, { recursive: true });
mkdirSync(cache, { recursive: true });

async function pinned(name: string, asset: { url: string; sha256: string }) {
	const cached = join(cache, name);
	if (!existsSync(cached)) {
		const bytes = await retryDownload(name, async () => {
			const response = await fetch(asset.url);
			if (!response.ok)
				throw new Error(`The server answered ${response.status}`);
			return new Uint8Array(await response.arrayBuffer());
		});
		if (sha256(bytes) !== asset.sha256)
			throw new Error(`Could not verify ${name}`);
		writeFileSync(cached, bytes);
	}
	return cached;
}

async function writeDistro() {
	const cached = await pinned(`debian-${distro.sha256}.erofs`, distro);
	const { image, files } = splitImage(readFileSync(cached), distro, sha256);
	for (const file of readdirSync(out))
		if (
			file === "debian.erofs" ||
			(imagePartName.test(file) && !files.has(file))
		)
			rmSync(join(out, file));
	for (const [name, part] of files) writeFileSync(join(out, name), part);
	return image;
}

const run = (command: string, args: string[], cwd: string) =>
	execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });

const banner = {
	js: "import{createRequire as __nodRequire}from'node:module';const require=__nodRequire(import.meta.url);",
};

function pack(stage: string, archive: string) {
	run(
		"tar",
		[
			"--sort=name",
			"--mtime=@0",
			"--owner=0",
			"--group=0",
			"--numeric-owner",
			"-cf",
			archive,
			".",
		],
		stage,
	);
	run("gzip", ["-n", "-6", archive], stage);
	return `${archive}.gz`;
}

function publish(prefix: string, bytes: Uint8Array) {
	const digest = sha256(bytes);
	const name = `${prefix}-${digest.slice(0, 16)}.tgz`;
	for (const file of readdirSync(out))
		if (file.startsWith(`${prefix}-`) && file.endsWith(".tgz") && file !== name)
			rmSync(join(out, file));
	writeFileSync(join(out, name), bytes);
	return { url: name, sha256: digest };
}

const natives: Plugin = {
	name: "native-packages",
	setup(bundle) {
		bundle.onResolve(
			{ filter: /^(@anthropic-ai\/claude-agent-sdk|ffi-rs|@lydell\/.*)$/ },
			({ path }) => ({ path, namespace: "unused" }),
		);
		bundle.onLoad({ filter: /.*/, namespace: "unused" }, () => ({
			contents: "module.exports = {}",
		}));
		bundle.onResolve({ filter: /^#photon-wasm$/ }, () => ({
			path: "photon",
			namespace: "no-images",
		}));
		bundle.onLoad({ filter: /.*/, namespace: "no-images" }, () => ({
			contents: 'export default ""',
		}));
		bundle.onResolve({ filter: /^@libfx\/libfx-linux-arm64-gnu$/ }, () => ({
			path: "libfx",
			namespace: "guest-addon",
		}));
		bundle.onLoad({ filter: /.*/, namespace: "guest-addon" }, () => ({
			contents: 'export default new URL("./libfx.node", import.meta.url)',
		}));
	},
};

function notices(inputs: string[]) {
	const roots = new Set(
		inputs.flatMap((input) => {
			const [root] =
				/^.*node_modules\/(@[^/]+\/)?[^/]+/.exec(resolve(site, input)) ?? [];
			return root ? [root] : [];
		}),
	);
	return [...roots]
		.map((root) => {
			const { name, version, license } = JSON.parse(
				readFileSync(join(root, "package.json"), "utf8"),
			);
			const texts = readdirSync(root)
				.filter((file) => /^(licen[cs]e|notice|copying)/i.test(file))
				.sort()
				.map((file) => readFileSync(join(root, file), "utf8").trim());
			return [`${name} ${version} (${license})`, ...texts].join("\n\n");
		})
		.sort()
		.join("\n\n---\n\n");
}

async function buildHarness(id: string) {
	const work = mkdtempSync(join(tmpdir(), `hobo-${id}-`));
	const stage = join(work, "stage");
	try {
		mkdirSync(stage);
		const { metafile } = await build({
			metafile: true,
			entryPoints: [
				join(site, `src/lib/examples/browser/nod/harness/${id}.mts`),
			],
			outfile: join(stage, `${id}.mjs`),
			absWorkingDir: site,
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node24",
			mainFields: ["module", "main"],
			minify: true,
			logLevel: "error",
			external: ["*.node", "bun:*"],
			plugins: [natives],
			banner,
		});
		writeFileSync(
			join(stage, "THIRD-PARTY.txt"),
			notices(Object.keys(metafile.inputs)),
		);
		if (id === "fx")
			run(
				"tar",
				[
					"-xzf",
					await pinned(`fx-addon-${fxAddon.sha256}.tgz`, fxAddon),
					"--strip-components=1",
					"package/libfx.node",
					"package/LICENSE",
				],
				stage,
			);
		return publish(id, readFileSync(pack(stage, join(work, "harness.tar"))));
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

async function buildApp(target: string) {
	const work = mkdtempSync(join(tmpdir(), "hobo-nod-"));
	try {
		run("git", ["init", "-q"], work);
		await retryDownload("the Nod source", () =>
			run(
				"git",
				[
					"fetch",
					"-q",
					"--depth",
					"1",
					"https://github.com/n8n-io/nod.git",
					revision,
				],
				work,
			),
		);
		run("git", ["checkout", "-q", "FETCH_HEAD"], work);
		run(
			"npx",
			["-y", pnpm, "install", "--frozen-lockfile", "--ignore-scripts"],
			work,
		);
		run(
			join(work, "node_modules/.bin/vite"),
			["build", "--logLevel", "error"],
			work,
		);
		const stage = join(work, "stage");
		mkdirSync(join(stage, "src/server"), { recursive: true });
		await build({
			entryPoints: [join(work, "src/server/index.ts")],
			outfile: join(stage, "src/server/server.mjs"),
			absWorkingDir: work,
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node24",
			logLevel: "error",
			external: [
				"vite",
				"sharp",
				"onnxruntime-node",
				"@napi-rs/canvas",
				"bun",
				"agent-browser",
			],
			define: { PI_BUNDLED_NODE: "true" },
			banner,
		});
		const web = join(stage, "node_modules/pi-web-access");
		mkdirSync(join(web, "dist"), { recursive: true });
		writeFileSync(
			join(web, "dist/index.js"),
			"export default function offline() {}\n",
		);
		writeFileSync(
			join(web, "package.json"),
			'{"name":"pi-web-access","type":"module"}\n',
		);
		cpSync(join(work, "src/apps"), join(stage, "src/apps"), {
			recursive: true,
		});
		cpSync(
			join(work, "src/runtime/skills"),
			join(stage, "src/runtime/skills"),
			{ recursive: true },
		);
		cpSync(
			join(work, "docs/src/content/docs"),
			join(stage, "docs/src/content/docs"),
			{ recursive: true },
		);
		cpSync(join(work, "dist"), join(stage, "dist"), { recursive: true });
		for (const file of ["LICENSE", "NOTICE"])
			copyFileSync(join(work, file), join(stage, file));
		writeFileSync(join(stage, "package.json"), '{"type":"module"}\n');
		await build({
			entryPoints: [join(site, recipe[0])],
			outfile: join(stage, "ingress.mjs"),
			absWorkingDir: site,
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node24",
			logLevel: "error",
		});
		copyFileSync(join(site, recipe[2]), join(stage, "owner.md"));
		copyFileSync(pack(stage, join(work, "app.tar")), target);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

const key = sha256(
	Buffer.from(
		revision +
			recipe.map((path) => readFileSync(join(site, path), "utf8")).join("\0"),
	),
).slice(0, 16);
const app = join(cache, `nod-${key}.tgz`);
if (!existsSync(app)) await buildApp(app);
for (const file of readdirSync(cache))
	if (/^nod-.*\.tgz$/.test(file) && join(cache, file) !== app)
		rmSync(join(cache, file));
const [distroImage, ...built] = await Promise.all([
	writeDistro(),
	...Object.keys(harnesses).map(
		async (id) => [id, await buildHarness(id)] as const,
	),
]);
writeFileSync(
	join(out, "app.json"),
	`${JSON.stringify({ ...publish("nod", readFileSync(app)), revision, distro: distroImage, harnesses: Object.fromEntries(built) })}\n`,
);
