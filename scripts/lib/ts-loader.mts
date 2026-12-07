import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "oxc-transform";

const JAVASCRIPT_EXTENSION = /\.([mc]?)js$/;
const TYPESCRIPT_EXTENSION = /\.[mc]?ts$/;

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

function stripTypes(file: string, source: string): string {
	const result = transformSync(file, source, {
		typescript: { onlyRemoveTypeImports: true },
	});
	const [error] = result.errors;
	if (error) throw new SyntaxError(`${file}: ${error.message}`);
	return result.code;
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		try {
			return nextResolve(specifier, context);
		} catch (error) {
			const fallback = typescriptSpecifier(specifier);
			const missing =
				error instanceof Error &&
				"code" in error &&
				error.code === "ERR_MODULE_NOT_FOUND";
			if (!missing || fallback === undefined) throw error;
			return nextResolve(fallback, context);
		}
	},
	load(url, context, nextLoad) {
		if (!url.startsWith("file:") || !TYPESCRIPT_EXTENSION.test(url)) {
			return nextLoad(url, context);
		}
		const file = fileURLToPath(url);
		return {
			format: context.format === "commonjs-typescript" ? "commonjs" : "module",
			source: stripTypes(file, readFileSync(file, "utf8")),
			shortCircuit: true,
		};
	},
});
