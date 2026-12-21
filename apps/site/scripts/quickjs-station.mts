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
	print(bytes: Uint8Array): Promise<string>;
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
	const core = (await jco.print(engine)).trim();
	if (!core.startsWith("(module") || !core.endsWith(")")) {
		throw new Error("Expected a QuickJS core module");
	}
	const intrinsics = Intrinsics.ALL & ~Intrinsics.PERFORMANCE;
	const wat = template
		.replace("INTRINSICS", String(intrinsics))
		.replace("SOURCE", watBytes(program))
		.replaceAll("PADDED", String(program.length + 1))
		.replaceAll("LENGTH", String(program.length))
		.replace("NOTICES", watBytes(notices))
		.replace("ENGINE", () => core.slice("(module".length, -1));
	const component = await jco.parse(wat);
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
