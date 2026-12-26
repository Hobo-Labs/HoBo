import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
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
let port = command.port;
if (port === 0) {
	const reservation = createServer();
	await new Promise<void>((resolve) =>
		reservation.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = reservation.address();
	port = z.object({ port: z.number() }).parse(address).port;
	process.stdout.write(`yard-port ${port}\n`);
	await new Promise<void>((resolve) => input.once("line", () => resolve()));
	await new Promise((resolve) => reservation.close(resolve));
}
async function serve(candidate: number) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await serveProductionCd({
				cwd: process.cwd(),
				env: process.env,
				hoboHome: process.cwd(),
				simulate: false,
				host: "127.0.0.1",
				port: candidate,
				log: (line: string) => process.stderr.write(`${line}\n`),
			});
		} catch (error) {
			if (attempt >= 40 || !String(error).includes("EADDRINUSE")) throw error;
			await setTimeout(50);
		}
	}
}
const server = await serve(port);
process.stdout.write(`${server.url}\n`);
