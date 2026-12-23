import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import type { OwnerChannel } from "#hobo/ci";

const root = realpathSync(path.join(import.meta.dirname, "..", ".."));

const ownerChannel: OwnerChannel = {
	async openUrl(url, message) {
		process.stderr.write(`${message}\n${url}\n`);
	},
	async captureSecret() {
		return undefined;
	},
	holds() {
		return false;
	},
};

async function resolveEntries(names: readonly string[]) {
	const session = await import("#hobo/cli/owner-store-session");
	const ci = await import("#hobo/ci");
	const sessions = session.createOwnerStoreSessions({
		signIn: session.ownerChannelSignIn({
			owner: ownerChannel,
			deps: {
				runCommand: ci.machineRunner(),
				which: (bin) => ci.whichOnPath(bin),
			},
		}),
	});
	const entries = new Map<string, string>();
	try {
		if ((await sessions.establish(root, "cd")).status !== "established")
			return entries;
		const store = sessions.entries(root, "cd");
		for (const name of names) {
			const value = (await store.read(name))?.trim();
			if (value) entries.set(name, value);
		}
		return entries;
	} finally {
		await sessions.close();
	}
}

function commit() {
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	if (git("status", "--porcelain"))
		throw new Error("Commit or remove every local change before a live run");
	return git("rev-parse", "HEAD");
}

if (process.argv.includes("--live"))
	execFileSync(
		"pnpm",
		[
			"exec",
			"turbo",
			"run",
			"build",
			"--filter=@hobo/example-try-site^...",
			"--filter=@hobo/cli",
			"--output-logs=errors-only",
		],
		{ cwd: root, stdio: ["ignore", 2, 2] },
	);

const { runCheckoutLive } = await import(
	"#hobo/example-try-site/checkout-live-command"
);
process.exitCode = await runCheckoutLive(process.argv.slice(2), {
	repository: root,
	resolveEntries,
	commit,
	print: (report) => console.log(JSON.stringify(report, null, 2)),
});
