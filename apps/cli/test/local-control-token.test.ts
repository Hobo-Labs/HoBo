import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
	handLocalControlToken,
	LOCAL_DEPLOYMENT_WORKER_STDIO,
} from "../src/local-control-token.js";

const reader = fileURLToPath(
	new URL("../src/local-control-token.ts", import.meta.url),
);

it("hands the control token on descriptor 3 and never in the child's environment", async () => {
	const token = "fixture-control-token";
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`const { readLocalControlToken } = await import(${JSON.stringify(reader)});
const received = readLocalControlToken();
process.send({ received, inEnvironment: Object.values(process.env).some((value) => value?.includes(${JSON.stringify(token)})) });`,
		],
		{ stdio: LOCAL_DEPLOYMENT_WORKER_STDIO },
	);
	const exited = once(child, "exit");
	handLocalControlToken(child, token);
	const [message] = await once(child, "message");
	await exited;
	expect(message).toEqual({ received: token, inEnvironment: false });
});

it("reads no control token when descriptor 3 was not handed over", async () => {
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`const { readLocalControlToken } = await import(${JSON.stringify(reader)});
process.send({ received: readLocalControlToken() ?? null });`,
		],
		{ stdio: ["ignore", "ignore", "ignore", "ignore", "ipc"] },
	);
	const [message] = await once(child, "message");
	expect(message).toEqual({ received: null });
});
