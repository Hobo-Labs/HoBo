import { exec, execFileSync, spawn, spawnSync } from "node:child_process";

declare const build: (
	root: string,
	args: readonly string[],
	command: string,
) => Promise<number>;
declare const launcher: {
	spawn(options: { command: string; args: readonly string[] }): void;
};

export const SOURCE_WORKSPACE_INSTALL_ARGS = Object.freeze([
	"install",
	"--frozen-lockfile",
	"--prefer-offline",
]);

export async function prepare(root: string): Promise<void> {
	await build(root, SOURCE_WORKSPACE_INSTALL_ARGS, "pnpm");
	spawnSync("pnpm", ["install", "--frozen-lockfile"]);
	spawn("pnpm", ["--filter", "./tools/x", "add", "left-pad"]);
	execFileSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["i"]);
	spawn("npx", ["wrangler", "deploy"]);
	spawn("npx", ["wrangler", "--yes"]);
	spawn("npm", ["exec", "create-thing"]);
	spawn("npm", ["init", "vite@latest"]);
	exec("pnpm rebuild esbuild");
	launcher.spawn({ command: "npx", args: ["wrangler", "deploy"] });
}
