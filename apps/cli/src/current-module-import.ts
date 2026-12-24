import { pathToFileURL } from "node:url";
import { typeCheckTypeScriptModule } from "./typescript-module-import.js";

let generation = 0;

export async function importCurrentModule(path: string): Promise<object> {
	if (/\.(?:ts|mts)$/u.test(path)) await typeCheckTypeScriptModule(path);
	const { CURRENT_IMPORT, forgetCommonJs } = await import(
		"./typescript-loader.js"
	);
	forgetCommonJs(path);
	generation += 1;
	return import(`${pathToFileURL(path).href}?${CURRENT_IMPORT}=${generation}`);
}
