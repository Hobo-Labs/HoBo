import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { checkFirstUse } from "../src/lib/examples/first-use-recording.ts";

const folder = process.argv[2];
if (!folder) {
	console.error("Usage: pnpm first-use:check <folder with the recording>");
	process.exit(2);
}
const files = new Map(
	await Promise.all(
		(await readdir(folder)).map(
			async (name) => [name, await readFile(path.join(folder, name))] as const,
		),
	),
);
const { problems } = checkFirstUse(files);
for (const problem of problems) console.error(`- ${problem}`);
console.log(
	problems.length > 0
		? "Do not publish this recording."
		: "The files, times, captions and text pass. This check cannot see what a frame shows or what the audio says. Follow the runbook’s review before you publish.",
);
process.exitCode = problems.length > 0 ? 1 : 0;
