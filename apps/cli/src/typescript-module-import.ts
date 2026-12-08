import { pathToFileURL } from "node:url";

let loaded: Promise<unknown> | undefined;
let generation = 0;

export async function importTypeScriptModule(path: string): Promise<object> {
	loaded ??= import("./typescript-loader.js");
	await loaded;
	generation += 1;
	return import(`${pathToFileURL(path).href}?hobo-import=${generation}`);
}
