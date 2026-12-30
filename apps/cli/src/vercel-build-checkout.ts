import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pinnedGitEnvironment, readPinnedGitLinks } from "@hobo/relay/ship";

export type VercelBuildCheckout = (
	source: string,
	sha: string,
) => Promise<{
	cwd: string;
	unchanged(): Promise<boolean>;
	close(): Promise<void>;
}>;

async function git(cwd: string, ...args: string[]) {
	const { stdout } = await promisify(execFile)("git", args, {
		cwd,
		timeout: 60_000,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
		env: {
			...pinnedGitEnvironment(),
			GIT_CONFIG_GLOBAL: devNull,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_ALLOW_PROTOCOL: args[0] === "clone" ? "file" : "",
		},
	});
	return stdout.trim();
}

async function cloneLocalRevision(
	source: string,
	destination: string,
	sha: string,
) {
	if (
		(await realpath(source)) !== source ||
		(await git(source, "rev-parse", "--show-toplevel")) !== source ||
		(await git(source, "rev-parse", "HEAD")) !== sha
	)
		throw new Error(
			"The build source moved or a pinned submodule needs initialization.",
		);
	await git(
		path.dirname(destination),
		"clone",
		"--quiet",
		"--local",
		"--shared",
		"--no-checkout",
		"--no-tags",
		"--",
		source,
		destination,
	);
	await git(destination, "remote", "remove", "origin");
	await git(destination, "checkout", "--quiet", "--detach", sha);
}

export const prepareVercelBuild: VercelBuildCheckout = async (source, sha) => {
	const root = await realpath(source);
	const links = readPinnedGitLinks({ cwd: root, sha });
	const scratch = await mkdtemp(path.join(tmpdir(), "hobo-vercel-"));
	const close = () =>
		rm(scratch, { recursive: true, force: true, maxRetries: 3 });
	try {
		const cwd = path.join(await realpath(scratch), "checkout");
		await cloneLocalRevision(root, cwd, sha);
		const revisions = new Map([[cwd, sha]]);
		for (const [file, commit] of links) {
			const target = path.join(cwd, file);
			await cloneLocalRevision(path.join(root, file), target, commit);
			revisions.set(target, commit);
		}
		return {
			cwd,
			close,
			async unchanged() {
				for (const [directory, commit] of revisions) {
					if (
						(await git(directory, "rev-parse", "HEAD")) !== commit ||
						(await git(
							directory,
							"status",
							"--porcelain",
							"--untracked-files=no",
							"--ignore-submodules=untracked",
						))
					)
						return false;
				}
				return true;
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
};
