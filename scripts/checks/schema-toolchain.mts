import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = (file: string) => readFileSync(file, "utf8");
const kernel = "packages/internal/core/kernel";
const relay = "packages/internal/providers/ci/gh-actions";
const adapter = `${kernel}/src/protobuf-codec.ts`;
const router = `${kernel}/src/protobuf.ts`;
const relayAdapter = `${relay}/src/relay-cache/binary.ts`;
const alternatives =
	/^(?:@bufbuild\/buf|@grpc\/proto-loader|grpc-tools|ts-proto|protobufjs-cli|protox|rscue|google-protobuf|pbf|protons-runtime|protocol-buffers|protobuf-es|@cue-lang\/cue)(?:$|\/|@)|^(?:@protobuf-ts\/|@protobufjs\/|@bufbuild\/buf-)/u;

function checkSources() {
	const sources = execFileSync("git", ["ls-files", "-z"], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	});
	for (const file of sources.split("\0")) {
		if (!/\.[cm]?[jt]sx?$/u.test(file)) continue;
		if (
			file === "scripts/test/relay-codec.test.ts" ||
			file === "scripts/test/schema-toolchain.test.ts"
		)
			continue;
		const source = read(file);
		if (
			!/protobuf|proto-loader|grpc-tools|ts-proto|protox|protons-runtime|protocol-buffers|bufbuild|\bpbf\b|rscue|cue-lang/u.test(
				source,
			)
		)
			continue;
		const clean = source
			.replace(/\/\*[\s\S]*?\*\//gu, "")
			.replace(/^\s*\/\/.*$/gmu, "");
		for (const [, specifier] of clean.matchAll(
			/(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["'`](?:npm:)?([^"'\s`]+)["'`]/gu,
		)) {
			if (!specifier) continue;
			if (alternatives.test(specifier))
				throw new Error(
					`${file} imports an unapproved schema tool ${specifier}`,
				);
			if (
				/(?:^|\/)protobufjs(?:[@/]|$)/u.test(specifier) &&
				!(
					(file === adapter || file === relayAdapter) &&
					specifier === "protobufjs/light.js"
				)
			)
				throw new Error(`${file} must use the shared protobuf adapter`);
			if (
				/\/protobuf-codec(?:\.|$)/u.test(specifier) &&
				file !== router &&
				file !== "scripts/dev/benchmark-protobuf.mts" &&
				file !== `${kernel}/test/protobuf.test.ts`
			)
				throw new Error(`${file} imports the private protobuf adapter`);
		}
		if (
			!source.includes("@bufbuild/protobuf") ||
			file === router ||
			file === "scripts/dev/benchmark-protobuf.mts" ||
			file === "tools/schema-tools/src/protobuf.ts" ||
			/(?:^|\/)(?:test|tests)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)
		)
			continue;
		const binarySource = clean
			.replace(/\bimport\(\s*["']@bufbuild\/protobuf["']\s*\)\.Message\b/gu, "")
			.replace(
				/\b(?:let|const)\s*\{\s*fromJson\s*\}\s*=\s*await\s+import\(\s*["']@bufbuild\/protobuf["']\s*\)/gu,
				"",
			);
		if (
			/@bufbuild\/protobuf\/wire|(?:import|export)\s*\{[^{}]*\b(?:fromBinary|toBinary|mergeFromBinary)\b[^{}]*\}\s*from\s*["'](?:npm:)?@bufbuild\/protobuf(?:@[^"']+)?["']|(?:\*\s*(?:as\s+\w+\s*)?from\s*|(?:import|require)\s*\(\s*)["'`](?:npm:)?@bufbuild\/protobuf(?:@[^"'`]+)?["'`]/u.test(
				binarySource,
			)
		)
			throw new Error(
				`${file} must import binary codecs from @hobo/core/protobuf`,
			);
	}
}

const generator = "tools/schema-tools/package.json";
const cue = /^cue = "(\d+\.\d+\.\d+)"$/mu.exec(read("mise.toml"))?.[1];
if (
	!cue ||
	!read("mise.lock").includes(`[[tools.cue]]\nversion = "${cue}"`) ||
	!read("tools/repo-root/src/cue-binary.ts").includes(
		`export const CUE_VERSION = "v${cue}"`,
	) ||
	!read("tools/cue-ts/go.mod").includes(`require cuelang.org/go v${cue}\n`)
)
	throw new Error("CUE versions must agree across mise, repo-root and cue-ts");
const approved = JSON.parse(read(generator)).dependencies;
if (
	approved.protoc !== "37.0.0" ||
	approved["@bufbuild/protoc-gen-es"] !== "2.17.0"
)
	throw new Error("Use pinned protoc and protoc-gen-es");
const files = execFileSync(
	"git",
	["ls-files", "-z", "--", "package.json", "*/package.json"],
	{ encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
);
for (const file of files.split("\0").filter(Boolean)) {
	const pkg = JSON.parse(read(file));
	for (const group of [
		pkg.dependencies,
		pkg.devDependencies,
		pkg.peerDependencies,
		pkg.optionalDependencies,
	]) {
		for (const [name, spec] of Object.entries(group ?? {})) {
			const target =
				/^npm:((?:@[^/]+\/)?[^@]+)/u.exec(String(spec))?.[1] ?? name;
			if (
				alternatives.test(target) ||
				alternatives.test(name) ||
				(name !== target &&
					[name, target].some((tool) =>
						[
							"protobufjs",
							"@bufbuild/protobuf",
							"protoc",
							"@bufbuild/protoc-gen-es",
						].includes(tool),
					)) ||
				(target === "protobufjs" &&
					(name !== target ||
						spec !== "8.8.1" ||
						![`${kernel}/package.json`, `${relay}/package.json`].includes(
							file,
						))) ||
				(target === "protoc" && (name !== target || file !== generator)) ||
				((target === "@bufbuild/protobuf" ||
					target === "@bufbuild/protoc-gen-es") &&
					spec !== approved["@bufbuild/protoc-gen-es"])
			)
				throw new Error(`${file}: unapproved schema tool ${name}@${spec}`);
		}
	}
}

checkSources();
function checkMeasurements() {
	const registry = read(router);
	const expected = new Set<string>();
	const rows = read("scripts/checks/schema-codecs.tsv")
		.trim()
		.split("\n")
		.slice(1);
	const seen = new Set<string>();
	for (const line of rows) {
		const [name, direction, workload, ...times] = line.split("\t");
		const key = `${direction} ${name}`;
		const results = times.map(Number);
		if (
			!name ||
			!(direction === "read" || direction === "write") ||
			seen.has(key) ||
			results.length !== 12 ||
			results.some((value) => !Number.isFinite(value) || value <= 0)
		)
			throw new Error(`Invalid codec benchmark ${key}`);
		seen.add(key);
		if (workload === "yard") {
			if (name !== "hobo.broker.yard.BindleDeploymentRequest")
				throw new Error(`Unexpected Yard workload ${key}`);
			continue;
		}
		if (workload !== "binary") throw new Error(`Unknown workload ${key}`);
		if (
			results.every((time, i) => i % 2 === 0 || time < (results.at(i - 1) ?? 0))
		)
			expected.add(key);
	}
	for (const direction of ["read", "write"]) {
		const list = registry
			.split(`const ${direction}WithProtobufJs = new Set([`)[1]
			?.split("]);")[0];
		if (!list) throw new Error(`Missing codec registry for ${direction}`);
		for (const entry of list.trim().replace(/,$/u, "").split(",")) {
			const name = /^"([A-Za-z_][\w.]*)"$/u.exec(entry.trim())?.[1];
			if (!name) throw new Error(`Invalid codec registry for ${direction}`);
			if (!expected.delete(`${direction} ${name}`))
				throw new Error(
					`No consistent protobufjs win for ${direction} ${name}`,
				);
		}
	}
	if (expected.size)
		throw new Error(
			`Missing measured protobufjs winners ${[...expected].join(", ")}`,
		);
}
checkMeasurements();
