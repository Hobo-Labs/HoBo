import { execFileSync } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadAppCatalog } from "../app-catalog.js";
import { BackendRefused, chooseBackend } from "./choose-backend.js";
import { PortInUse, servePage } from "./serve.js";
import { supabaseStack } from "./supabase-stack.js";

const repository = path.join(import.meta.dirname, "..", "..", "..");
const place = { project: "hobo-issue-tracker", port: 55431 };
const usage =
	"Usage: pnpm -C examples/try-site issue-tracker start [--backend=<name>]|reset|check";

async function start(backend: string) {
	const { apps } = await loadAppCatalog(repository);
	const app = apps.find(({ id }) => id === "issue-tracker");
	if (!app) throw new Error("The issue tracker has no listing.");
	const { name } = chooseBackend(app, backend);
	const stack = supabaseStack(place);
	await using site = await servePage(4327);
	const interrupted = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM"])
		process.on(signal, () => interrupted.abort());
	console.log(
		`Starting ${name} on this computer. The first start downloads its containers.`,
	);
	try {
		site.connect(await stack.start());
		if (!interrupted.signal.aborted) {
			console.log(
				`Open ${site.url}\nPress Ctrl+C to stop. Your issues are kept.`,
			);
			await once(interrupted.signal, "abort");
		}
	} catch (error) {
		if (!interrupted.signal.aborted) throw error;
	} finally {
		await stack.stop();
	}
	console.log("Stopped. Run the reset command to delete the issues.");
}

async function reset() {
	const stack = supabaseStack(place);
	await stack.remove();
	const leftovers = await stack.leftovers();
	if (leftovers.length > 0)
		throw new Error(`These are still here: ${leftovers.join(", ")}`);
	console.log("Deleted the accounts, issues, files and containers.");
}

async function check() {
	const { checkIssueTracker } = await import("./check.js");
	const git = (...args: readonly string[]) =>
		execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
	const revision = git("rev-parse", "HEAD");
	const uncommittedChanges = git("status", "--porcelain") !== "";
	const result = await checkIssueTracker((step) =>
		console.error(`${Math.round(performance.now() / 1000)}s  ok  ${step}`),
	);
	console.log(
		JSON.stringify(
			{
				execution: "local",
				date: new Date().toISOString().slice(0, 10),
				revision,
				uncommittedChanges,
				...result,
				leftovers: 0,
			},
			null,
			2,
		),
	);
}

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { backend: { type: "string" } },
});
const [action] = positionals;
try {
	if (positionals.length !== 1) throw new TypeError(usage);
	if (action !== "start" && values.backend !== undefined)
		throw new TypeError(`Only start takes --backend.\n${usage}`);
	if (action === "start") await start(values.backend ?? "supabase");
	else if (action === "reset") await reset();
	else if (action === "check") await check();
	else throw new TypeError(usage);
} catch (error) {
	if (
		!(error instanceof BackendRefused) &&
		!(error instanceof PortInUse) &&
		!(error instanceof TypeError)
	)
		throw error;
	console.error(error.message);
	process.exitCode = 1;
}
