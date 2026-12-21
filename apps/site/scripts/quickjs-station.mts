import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transform } from "esbuild";
import { Intrinsics } from "quickjs-wasi";

const resolve = createRequire(import.meta.url).resolve;
export const enginePath = resolve("quickjs-wasi/quickjs.wasm");
export const adapterPath = new URL("./quickjs-station.wat.in", import.meta.url);
export const noticesPath = new URL(
	"../public/quickjs-licenses.txt",
	import.meta.url,
);

export interface ComponentTools {
	parse(text: string): Promise<Uint8Array>;
	componentEmbed(options: {
		witSource: string;
		world: string;
		dummy: boolean;
	}): Promise<Uint8Array>;
	componentNew(bytes: Uint8Array): Promise<Uint8Array>;
	componentWit(bytes: Uint8Array): Promise<string>;
}

function watBytes(bytes: Buffer) {
	return bytes.toString("hex").replace(/../g, "\\$&");
}

const coreHeader = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
const componentWithCore = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0, 1]);

function insertEngine(shell: Uint8Array, engine: Buffer) {
	const prefix = componentWithCore.length;
	if (
		!componentWithCore.equals(shell.subarray(0, prefix)) ||
		!coreHeader.equals(engine.subarray(0, coreHeader.length))
	)
		throw new Error("Expected a leading core module and a QuickJS binary");
	let offset = prefix;
	let size = 0;
	for (let shift = 0; ; shift += 7) {
		const byte = shell[offset++];
		if (byte === undefined || shift > 28)
			throw new Error("Invalid engine section length");
		size += (byte & 127) * 2 ** shift;
		if (byte < 128) break;
	}
	if (
		size < coreHeader.length ||
		offset + size > shell.length ||
		!coreHeader.equals(shell.subarray(offset, offset + coreHeader.length))
	)
		throw new Error("Invalid engine module");
	const length = [];
	let remaining = size + engine.length - coreHeader.length;
	while (remaining >= 128) {
		length.push((remaining & 127) | 128);
		remaining >>>= 7;
	}
	length.push(remaining);
	return Buffer.concat([
		componentWithCore,
		Buffer.from(length),
		engine,
		shell.subarray(offset + coreHeader.length),
	]);
}

export async function buildQuickJsStation(
	jco: ComponentTools,
	input: { sourcePath: string; witWorld: string },
): Promise<Uint8Array> {
	const [source, engine, template, notices] = await Promise.all([
		readFile(input.sourcePath, "utf8"),
		readFile(enginePath),
		readFile(adapterPath, "utf8"),
		readFile(noticesPath),
	]);
	const { code } = await transform(source, {
		format: "iife",
		globalName: "guest",
		target: "es2022",
		minify: true,
	});
	const program = Buffer.from(`(() => {
		"use strict";
		${code}
		return (exampleId, stationId, method, path, bodyJson) => {
			const {status, bodyJson: response} = guest.invoke({exampleId, stationId, method, path, bodyJson});
			return [status, response];
		};
	})()`);
	const intrinsics = Intrinsics.ALL & ~Intrinsics.PERFORMANCE;
	const wat = template
		.replace("INTRINSICS", String(intrinsics))
		.replace("SOURCE", watBytes(program))
		.replaceAll("PADDED", String(program.length + 1))
		.replaceAll("LENGTH", String(program.length))
		.replace("NOTICES", watBytes(notices));
	const component = insertEngine(await jco.parse(wat), engine);
	const reference = await jco.componentNew(
		await jco.componentEmbed({
			witSource: input.witWorld,
			world: "browser-station",
			dummy: true,
		}),
	);
	if (
		(await jco.componentWit(component)) !== (await jco.componentWit(reference))
	) {
		throw new Error(
			"QuickJS station exports differ from the browser-station WIT world",
		);
	}
	return component;
}
