import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	componentEmbed,
	componentNew,
	componentWit,
} from "@bytecodealliance/jco-transpile/wasm-tools";
import {
	type RealComponentizeImpl,
	validateRealWasmComponent,
} from "@hobo/runtime-componentize";
import { componentize } from "componentize-qjs";
import { init, parse } from "es-module-lexer";
import { WASI_HTTP_OUTGOING } from "../wit.js";

const privateOutgoing = "hobo:http/outgoing-handler@0.2.0";
const witRoot = fileURLToPath(new URL("../../wit/", import.meta.url));

async function bindOutgoing(source: string) {
	await init();
	const [imports] = parse(source);
	for (const binding of [...imports].reverse()) {
		if (binding.type === "static" && binding.specifier === WASI_HTTP_OUTGOING) {
			source =
				source.slice(0, binding.start) +
				privateOutgoing +
				source.slice(binding.end);
		}
	}
	return source;
}

async function restoreOutgoing(component: Buffer, world: string) {
	validateRealWasmComponent(component);
	const reference = await componentNew(
		await componentEmbed({ witPath: witRoot, world, dummy: true }),
	);
	const expected = await componentWit(reference);
	const offset = component.indexOf(privateOutgoing);
	if (
		offset < 0 ||
		Buffer.byteLength(privateOutgoing) !==
			Buffer.byteLength(WASI_HTTP_OUTGOING) ||
		(await componentWit(component)) !==
			expected.replace(WASI_HTTP_OUTGOING, privateOutgoing)
	) {
		throw new Error("Unexpected resolver component imports");
	}
	component.write(WASI_HTTP_OUTGOING, offset, "utf8");
	if ((await componentWit(component)) !== expected)
		throw new Error("Resolver component differs from its WIT world");
}

export const compileResolver: RealComponentizeImpl = async (
	entry,
	{ witSource, witPath, worldName },
) => {
	const dependency = "wasi-http-outgoing-handler.wit";
	const [source, http] = await Promise.all([
		readFile(entry, "utf8"),
		readFile(join(witRoot, "deps", dependency), "utf8"),
	]);
	await mkdir(join(witPath, "deps"));
	await Promise.all([
		writeFile(
			join(witPath, "world.wit"),
			witSource.replace(WASI_HTTP_OUTGOING, privateOutgoing),
		),
		writeFile(
			join(witPath, "deps", dependency),
			http.replace("package wasi:http", "package hobo:http"),
		),
	]);
	const { component } = await componentize({
		witPath,
		world: worldName,
		jsSource: await bindOutgoing(source),
		sync: true,
		optSize: true,
		stubWasi: true,
	});
	await restoreOutgoing(component, worldName);
	return { component };
};
