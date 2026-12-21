import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
	glob,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import { create, fromBinary } from "@bufbuild/protobuf";
import {
	CodeGeneratorRequestSchema,
	FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";
import { protocGenEs } from "@bufbuild/protoc-gen-es/dist/cjs/src/protoc-gen-es-plugin.js";
import { parse } from "yaml";
import { isJsonObject, isJsonString } from "./json.js";

const run = promisify(execFile);
const requireLocal = createRequire(import.meta.url);
const assets: { platform: string; arch: string; executable: string }[] =
	requireLocal("protoc/assets.json");
const asset = assets.find(
	(a) => a.platform === process.platform && a.arch === process.arch,
);
if (!asset)
	throw new Error(`No pinned protoc for ${process.platform}/${process.arch}`);
const protoc = join(
	dirname(requireLocal.resolve("protoc/package.json")),
	"bin",
	asset.executable,
);

export async function generatePackageProtos(
	pkg: { dataModelsDir: string },
	invocation: { bufTemplate: string },
	outputDir: string,
): Promise<void> {
	const cwd = pkg.dataModelsDir;
	const marker = join(cwd, "buf.yaml");
	if (existsSync(marker)) {
		const module: unknown = parse(await readFile(marker, "utf8"));
		if (
			!isJsonObject(module) ||
			module.version !== "v2" ||
			Object.keys(module).some(
				(key) => !["version", "lint", "breaking"].includes(key),
			)
		)
			throw new Error(`Unsupported module configuration: ${marker}`);
	}
	const local = join(cwd, "buf.gen.yaml");
	const template = existsSync(local) ? local : invocation.bufTemplate;
	const config: unknown = parse(await readFile(template, "utf8"));
	const plugin =
		isJsonObject(config) &&
		config.version === "v2" &&
		Object.keys(config).every((k) => k === "version" || k === "plugins") &&
		Array.isArray(config.plugins) &&
		config.plugins.length === 1
			? config.plugins[0]
			: undefined;
	if (
		!isJsonObject(plugin) ||
		plugin.local !== "protoc-gen-es" ||
		plugin.out !== "." ||
		Object.keys(plugin).some((k) => !["local", "out", "opt"].includes(k)) ||
		!Array.isArray(plugin.opt) ||
		!plugin.opt.every(isJsonString) ||
		!plugin.opt.includes("target=ts")
	) {
		throw new Error(`Unsupported Protobuf-ES template: ${template}`);
	}
	const files = [];
	for await (const file of glob("**/*.proto", { cwd }))
		files.push(file.split(sep).join("/"));
	if (!files.length) throw new Error(`No .proto files in ${cwd}`);
	files.sort();
	const temp = await mkdtemp(join(tmpdir(), "hobo-protoc-"));
	try {
		const descriptor = join(temp, "schema.bin");
		await run(
			protoc,
			[
				"--include_imports",
				"--include_source_info",
				`--descriptor_set_out=${descriptor}`,
				...files.map((f) => `./${f}`),
			],
			{ cwd },
		);

		const { file } = fromBinary(
			FileDescriptorSetSchema,
			await readFile(descriptor),
		);
		const response = protocGenEs.run(
			create(CodeGeneratorRequestSchema, {
				fileToGenerate: files,
				protoFile: file,
				parameter: plugin.opt.join(","),
			}),
		);
		if (response.error) throw new Error(response.error);
		for (const generated of response.file) {
			const path = join(outputDir, generated.name);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, generated.content);
		}
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}
