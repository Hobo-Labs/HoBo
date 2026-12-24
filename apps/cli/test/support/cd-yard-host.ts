import { registerHooks } from "node:module";
import { createInterface } from "node:readline";
import { type StopPoint, stopAfterCommit } from "./stop-after-commit.js";

export type HostCommand = Readonly<{
	aheadMs: number;
	port: number;
	stop?: StopPoint;
}>;

const ports = new URL("./cd-yard-host-ports.ts", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		return /\/cd-production-host\.[jt]s$/u.test(context.parentURL ?? "") &&
			/\/cd-(?:release-session|production-inputs)\.js$/u.test(specifier)
			? { url: ports, shortCircuit: true }
			: next(specifier, context);
	},
});
const { serveProductionCd } = await import("../../src/cd-production-host.js");
const realNow = Date.now;
let aheadMs = 0;
Date.now = () => realNow() + aheadMs;
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
	aheadMs = JSON.parse(line).aheadMs;
});
const command: HostCommand = await new Promise((resolve) =>
	input.once("line", (line) => resolve(JSON.parse(line))),
);
if (command.stop) stopAfterCommit(command.stop);
const server = await serveProductionCd({
	cwd: process.cwd(),
	env: process.env,
	hoboHome: process.cwd(),
	simulate: false,
	host: "127.0.0.1",
	port: command.port,
	log: (line: string) => process.stderr.write(`${line}\n`),
});
process.stdout.write(`${server.url}\n`);
