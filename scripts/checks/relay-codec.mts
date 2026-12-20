import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const workspace = "packages/internal/providers/ci/gh-actions";
const root = join(workspace, "src/relay-cache");
const manifest = JSON.parse(
	readFileSync(join(workspace, "package.json"), "utf8"),
);
if (manifest.dependencies?.protobufjs !== "8.8.1")
	throw new Error("Relay OAuth requires protobufjs 8.8.1");
for (const section of [
	manifest.dependencies,
	manifest.optionalDependencies,
	manifest.devDependencies,
	manifest.peerDependencies,
]) {
	for (const [name, spec] of Object.entries(section ?? {})) {
		if (
			/^(?:google-protobuf|protobufjs-cli|ts-proto|@protobuf-ts\/|@grpc\/proto-loader)/.test(
				name,
			) ||
			/^npm:(?:protobufjs|google-protobuf|ts-proto|@protobuf-ts\/|@bufbuild\/protobuf|@grpc\/proto-loader)/.test(
				String(spec),
			)
		)
			throw new Error(`Unapproved relay codec dependency ${name}`);
	}
}
for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
	if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
	const text = readFileSync(join(root, file), "utf8");
	if (
		/\b(?:fromBinary|mergeFromBinary|toBinary)\b|@bufbuild\/protobuf\/wire/.test(
			text,
		)
	)
		throw new Error(`${file} must use the relay binary adapter`);
	for (const [, specifier] of text.matchAll(
		/["'](protobufjs(?:\/[^"']*)?)["']/g,
	)) {
		if (file !== "binary.ts" || specifier !== "protobufjs/light.js")
			throw new Error(`${file} must use the relay binary adapter`);
	}
}
