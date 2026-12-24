import { createInterface } from "node:readline";
import "@hobo/data-node-sqlite/install";
import {
	HoboAlchemyAuthError,
	runHoboAlchemySetup,
} from "../src/alchemy-auth-bootstrap.js";

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { secret, ...options } = JSON.parse((await lines.next()).value);
process.stdout.write("ready\n");
await lines.next();
try {
	const { profile } = await runHoboAlchemySetup({
		...options,
		resolveOwnerSecret: (name: string) =>
			name === "HOBO_AUTH_SECRET" ? secret : undefined,
	});
	process.stdout.write(`${JSON.stringify({ box: profile.boxId })}\n`);
} catch (error) {
	const code =
		error instanceof HoboAlchemyAuthError ? error.code : "unexpected";
	process.stdout.write(`${JSON.stringify({ code, message: String(error) })}\n`);
}
process.stdin.destroy();
