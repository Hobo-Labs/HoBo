import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const root = realpathSync(path.join(import.meta.dirname, "..", ".."));

async function resolveEntries(names: readonly string[]) {
	const { createCdOwnerSessions } = await import(
		"#hobo/cli/cd-release-session"
	);
	const sessions = createCdOwnerSessions({ cwd: root, env: process.env });
	const entries = new Map<string, string>();
	try {
		const session = await sessions.establish(root, "cd");
		if (session.status === "unchosen")
			throw new Error("Choose an owner store with HoBo before a live run");
		if (session.status !== "established")
			throw new Error(
				`Owner store sign-in needed: ${session.reason ?? session.code}`,
			);
		const store = sessions.entries(root, "cd");
		for (const name of names) {
			const value = (await store.read(name))?.trim();
			if (value) entries.set(name, value);
		}
	} finally {
		await sessions.close().catch(() => {
			console.error("The owner store did not confirm the sign-out.");
		});
	}
	return entries;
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
