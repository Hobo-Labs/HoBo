import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

let serving = false;
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk: string | Uint8Array) => {
	serving = true;
	return write(chunk);
};
registerHooks({
	load(url, context, nextLoad) {
		if (serving && url.startsWith("file:"))
			appendFileSync("late-modules.txt", `${url}\n`);
		return nextLoad(url, context);
	},
});
