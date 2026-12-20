import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = (file: string) => readFileSync(file, "utf8");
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
				/^(?:@bufbuild\/buf(?:-|$)|@protobuf-ts\/|grpc-tools$|ts-proto$|protobufjs-cli$|protox$|rscue$|google-protobuf$)/u.test(
					target,
				) ||
				(target === "protoc" && (name !== target || file !== generator)) ||
				((target === "@bufbuild/protobuf" ||
					target === "@bufbuild/protoc-gen-es") &&
					spec !== approved["@bufbuild/protoc-gen-es"])
			)
				throw new Error(`${file}: unapproved schema tool ${name}@${spec}`);
		}
	}
}
