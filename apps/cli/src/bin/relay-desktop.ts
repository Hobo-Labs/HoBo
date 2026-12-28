import { openInBrowser } from "@hobo/ci-cli";
import { isUnattended } from "../operational-session.js";
import { runRelayDesktop } from "../relay-desktop.js";

const stop = new AbortController();
const cancel = () => stop.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
try {
	process.exitCode = await runRelayDesktop({
		args: process.argv.slice(2),
		interactive:
			Boolean(process.stdin.isTTY && process.stderr.isTTY) &&
			!isUnattended(process.env),
		signal: stop.signal,
		open: openInBrowser,
		emit: (line) => process.stderr.write(`${line}\n`),
	});
} finally {
	process.off("SIGINT", cancel);
	process.off("SIGTERM", cancel);
}
