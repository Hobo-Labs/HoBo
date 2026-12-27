import { createServer } from "node:http";
import { composeCdHost, openCdRuntime } from "@hobo/cli/cd-platform";
import { z } from "zod";
import { createCdHttpEntry } from "../../src/index.js";

const [home = ""] = process.argv.slice(2);
const opened = await openCdRuntime({
	env: {},
	home,
	cwd: home,
	simulate: false,
});
if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
const host = await composeCdHost({
	runtime: opened.value,
	holderId: "dashboard",
});
for (const operatorReads of ["allow", "deny"] as const) {
	const server = createServer(
		createCdHttpEntry(async () => host, { operatorReads }),
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = z.object({ port: z.number() }).parse(server.address());
	process.stdout.write(`http://127.0.0.1:${port}\n`);
}
