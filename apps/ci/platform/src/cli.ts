import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { configureHostedCi, integrations } from "./configure.js";
import { runnerOrder } from "./index.js";

const { values } = parseArgs({
	options: {
		"relay-config": { type: "string" },
		account: { type: "string" },
		"relay-origin": { type: "string" },
	},
});

function configuration() {
	if (!Object.keys(values).length)
		return JSON.stringify({ runnerOrder, integrations }, null, "\t");
	const { "relay-config": path, account, "relay-origin": origin } = values;
	if (!path || !account || !origin)
		throw new Error(
			"Pass --relay-config, --account and --relay-origin together",
		);
	return configureHostedCi(readFileSync(path, "utf8"), account, origin);
}

process.stdout.write(`${configuration()}\n`);
