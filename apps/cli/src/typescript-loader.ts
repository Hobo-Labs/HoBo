import { readFileSync } from "node:fs";
import {
	createRequire,
	type ResolveFnOutput,
	type ResolveHookContext,
	registerHooks,
} from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const JAVASCRIPT_EXTENSION = /\.([mc]?)js$/u;
const TYPESCRIPT_EXTENSION = /\.[mc]?ts$/u;
const REGISTERED = Symbol.for("hobo.typescript-loader");

function isRelative(specifier: string): boolean {
	return (
		specifier.startsWith(".") ||
		specifier.startsWith("/") ||
		specifier.startsWith("file:")
	);
}

function typescriptSpecifier(specifier: string): string | undefined {
	const match = JAVASCRIPT_EXTENSION.exec(specifier);
	if (!match || !isRelative(specifier)) return undefined;
	return `${specifier.slice(0, match.index)}.${match[1]}ts`;
}

function isTypeScriptFile(url: string): boolean {
	if (!url.startsWith("file:")) return false;
	return TYPESCRIPT_EXTENSION.test(new URL(url).pathname);
}

const DECORATOR = /^[\t ]*@[A-Za-z_$]|\b(?:export|default)\s+@[A-Za-z_$]/mu;

type EsbuildTransform = (
	source: string,
	options: {
		loader: "ts";
		format: "cjs" | "esm";
		sourcefile: string;
		supported: { decorators: boolean };
	},
) => { code: string };

let lowerDecorators: EsbuildTransform | undefined;

type OxcTransform = typeof import("oxc-transform").transformSync;

let stripTypeScript: OxcTransform | undefined;

function stripTypes(file: string, source: string, format: string): string {
	if (DECORATOR.test(source)) {
		lowerDecorators ??= (
			createRequire(import.meta.url)("esbuild") as {
				transformSync: EsbuildTransform;
			}
		).transformSync;
		return lowerDecorators(source, {
			loader: "ts",
			format: format === "commonjs" ? "cjs" : "esm",
			sourcefile: file,
			supported: { decorators: false },
		}).code;
	}
	stripTypeScript ??= (
		createRequire(import.meta.url)("oxc-transform") as {
			transformSync: OxcTransform;
		}
	).transformSync;
	const result = stripTypeScript(file, source, {
		typescript: { onlyRemoveTypeImports: true },
	});
	const [error] = result.errors;
	if (error) throw new SyntaxError(`${file}: ${error.message}`);
	return result.code;
}

export const CURRENT_IMPORT = "hobo-current";

function isInstalled(url: string): boolean {
	return url.includes("/node_modules/");
}

export function forgetCommonJs(file: string): void {
	const { cache } = createRequire(import.meta.url);
	const pending = [file];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const loaded = cache[next];
		if (loaded === undefined) continue;
		delete cache[next];
		for (const child of loaded.children)
			if (!isInstalled(pathToFileURL(child.filename).href))
				pending.push(child.filename);
	}
}

function keepCurrent(
	specifier: string,
	context: ResolveHookContext,
	url: string,
): string {
	if (
		!context.parentURL?.startsWith("file:") ||
		!url.startsWith("file:") ||
		!(isRelative(specifier) || specifier.startsWith("#")) ||
		isInstalled(url)
	)
		return url;
	const current = new URL(context.parentURL).searchParams.get(CURRENT_IMPORT);
	if (current === null) return url;
	forgetCommonJs(fileURLToPath(url));
	const next = new URL(url);
	next.searchParams.set(CURRENT_IMPORT, current);
	return next.href;
}

const scope = globalThis as { [REGISTERED]?: true };
if (scope[REGISTERED] !== true) {
	scope[REGISTERED] = true;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			const current = (resolved: ResolveFnOutput): ResolveFnOutput => ({
				...resolved,
				url: keepCurrent(specifier, context, resolved.url),
			});
			try {
				return current(nextResolve(specifier, context));
			} catch (error) {
				const fallback = typescriptSpecifier(specifier);
				const missing =
					error instanceof Error &&
					"code" in error &&
					error.code === "ERR_MODULE_NOT_FOUND";
				if (!missing || fallback === undefined) throw error;
				return current(nextResolve(fallback, context));
			}
		},
		load(url, context, nextLoad) {
			if (!isTypeScriptFile(url)) return nextLoad(url, context);
			const file = fileURLToPath(url);
			const format =
				context.format === "commonjs-typescript" ? "commonjs" : "module";
			return {
				format,
				source: stripTypes(file, readFileSync(file, "utf8"), format),
				shortCircuit: true,
			};
		},
	});
}
