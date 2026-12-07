import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

type ScopedImport = (url: string) => Promise<object>;

let scopedImport: Promise<ScopedImport> | undefined;
let generation = 0;

function typescriptScope(): Promise<ScopedImport> {
	scopedImport ??= import("tsx/esm/api").then(({ register }) => {
		const scope = register({ namespace: "hobo-cli-typescript-modules" });
		return (url: string) => scope.import(url, import.meta.url);
	});
	return scopedImport;
}

export async function importTypeScriptModule(path: string): Promise<object> {
	await typeCheckTypeScriptModule(path);
	const load = await typescriptScope();
	generation += 1;
	return load(`${pathToFileURL(path).href}?hobo-import=${generation}`);
}

export class TypeScriptModuleTypeError extends TypeError {
	readonly code = "HOBO_MODULE_TYPE_ERROR";
}

const typeChecked = new Map<string, Promise<void>>();

export async function typeCheckTypeScriptModule(path: string): Promise<void> {
	const key = `${path}:${(await stat(path)).mtimeMs}`;
	let checked = typeChecked.get(key);
	if (checked === undefined) {
		checked = checkModuleTypes(path);
		typeChecked.set(key, checked);
	}
	return checked;
}

async function checkModuleTypes(path: string): Promise<void> {
	const { default: ts } = await import("typescript");
	const configPath = ts.findConfigFile(dirname(path), ts.sys.fileExists);
	const parsed =
		configPath === undefined
			? undefined
			: ts.getParsedCommandLineOfConfigFile(configPath, undefined, {
					...ts.sys,
					onUnRecoverableConfigFileDiagnostic: () => {},
				});
	const {
		rootDir: _rootDir,
		outDir: _outDir,
		...configured
	} = parsed?.options ?? {
		strict: true,
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
		target: ts.ScriptTarget.ES2022,
	};
	const program = ts.createProgram([path], {
		...configured,
		noEmit: true,
		composite: false,
		declaration: false,
		skipLibCheck: true,
	});
	const source = program.getSourceFile(path);
	const diagnostics = [
		...program.getSyntacticDiagnostics(source),
		...program.getSemanticDiagnostics(source),
	].filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
	if (diagnostics.length > 0)
		throw new TypeScriptModuleTypeError(
			ts.formatDiagnostics(diagnostics, {
				getCanonicalFileName: (fileName) => fileName,
				getCurrentDirectory: () => dirname(path),
				getNewLine: () => "\n",
			}),
		);
}
