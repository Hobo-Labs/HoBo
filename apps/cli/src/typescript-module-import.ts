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
	const load = await typescriptScope();
	generation += 1;
	return load(`${pathToFileURL(path).href}?hobo-import=${generation}`);
}
