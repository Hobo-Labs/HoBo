import { resolve } from "node:path";
import { build, type Plugin } from "esbuild";
import {
	campBinary,
	compilePacking,
	compileRelay,
	greetingHandlers,
} from "../src/lib/examples/live/build-worker.js";

const live = "src/lib/examples/live";
const packing = await compilePacking();
const relay = await compileRelay();
const wasm = campBinary().toString("base64");
const precompile: Plugin = {
	name: "portable-examples",
	setup(builder) {
		builder.onResolve({ filter: /^(?:@hobo|\.)/ }, async (args) => {
			if (args.pluginData) return;
			const result = await builder.resolve(args.path, {
				resolveDir: args.resolveDir,
				kind: args.kind,
				pluginData: { skip: true },
			});
			return { ...result, sideEffects: false, pluginData: undefined };
		});
		builder.onResolve({ filter: /^node:crypto$/ }, (args) =>
			!args.importer.includes("cloudflare/dist/temporary-pow") &&
			!args.importer.includes("policy/dist/policy-ir")
				? { path: args.path, external: true, sideEffects: false }
				: { path: resolve(live, "edge/hash.ts") },
		);
		builder.onLoad({ filter: /[/\\]live[/\\]build-worker\.ts$/ }, () => ({
			contents:
				"export const greetingHandlers=()=>" +
				JSON.stringify(greetingHandlers()) +
				";export const compileRelay=()=>" +
				JSON.stringify(relay) +
				";export const compilePacking=()=>" +
				JSON.stringify(packing) +
				";export const campBinary=()=>{const b=" +
				JSON.stringify(wasm) +
				";return Object.assign(Uint8Array.from(atob(b),c=>c.charCodeAt(0)),{toString:()=>b})};",
		}));
	},
};

export async function buildPortable(entry: string, outfile: string) {
	await build({
		entryPoints: [`${live}/${entry}`],
		platform: "browser",
		external: ["node:*", "esbuild"],
		format: "esm",
		bundle: true,
		target: "es2022",
		minify: true,
		plugins: [precompile],
		outfile,
		banner: {
			js: "const Buffer={byteLength:t=>new TextEncoder().encode(t).length};",
		},
	});
}
