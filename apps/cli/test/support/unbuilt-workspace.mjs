import { registerHooks } from "node:module";

const BUILT_WORKSPACE_FILE = /^file:(?!.*\/node_modules\/).*\/dist\//u;

let initializeAnswered = false;
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => {
	initializeAnswered = true;
	return write(...args);
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		const resolved = nextResolve(specifier, context);
		if (initializeAnswered || !BUILT_WORKSPACE_FILE.test(resolved.url))
			return resolved;
		throw Object.assign(new Error(`${specifier} is not built yet`), {
			code: "ERR_MODULE_NOT_FOUND",
		});
	},
});
