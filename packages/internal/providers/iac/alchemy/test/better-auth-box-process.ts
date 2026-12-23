import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { planBetterAuthBundle } from "@hobo/packs-better-auth";
import { betterAuth } from "better-auth";
import { toNodeHandler } from "better-auth/node";
import pg from "pg";
import { parseBetterAuthHostDotEnv } from "./better-auth-host-harness.js";
import { betterAuthOptions } from "./better-auth-runtime.js";

const input = createInterface({ input: process.stdin });
const { value } = await input[Symbol.asyncIterator]().next();
const { url, namespace, secret } = JSON.parse(value);
const inputs = parseBetterAuthHostDotEnv();
const pool = new pg.Pool({
	connectionString: url,
	max: 2,
	onConnect: async (client) => {
		await client.query("SELECT set_config('search_path', $1, false)", [
			pg.escapeIdentifier(namespace),
		]);
	},
});
const auth = betterAuth(
	betterAuthOptions(
		pool,
		planBetterAuthBundle(inputs.configInput, inputs.portsInput),
		secret,
	),
);
const server = createServer(toNodeHandler(auth));
server.listen(0, "127.0.0.1", () => {
	process.stdout.write(`${JSON.stringify(server.address())}\n`);
});
