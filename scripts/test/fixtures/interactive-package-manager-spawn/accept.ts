import { exec, execFileSync, spawn, spawnSync } from "node:child_process";

declare const build: (
	root: string,
	args: readonly string[],
	command: string,
) => Promise<number>;
declare const launcher: {
	spawn(options: { command: string; args: readonly string[] }): void;
};
declare const nonInteractive: (args: readonly string[]) => readonly string[];

export const SOURCE_WORKSPACE_INSTALL_ARGS = Object.freeze([
	"install",
	"--frozen-lockfile",
	"--prefer-offline",
	"--config.confirmModulesPurge=false",
]);

export async function prepare(root: string, args: string[]): Promise<void> {
	await build(root, SOURCE_WORKSPACE_INSTALL_ARGS, "pnpm");
	spawnSync("pnpm", ["install", "--config.confirmModulesPurge=false"]);
	spawnSync("pnpm", nonInteractive(["install"]));
	spawnSync("pnpm", ["install", ...args]);
	spawnSync("pnpm", ["run", "build"]);
	spawnSync("pnpm", ["exec", "turbo", "run", "build"]);
	spawnSync("pnpm", []);
	execFileSync("pnpm", ["--version"]);
	spawn("npx", ["--yes", "wrangler", "deploy"]);
	spawn("npx", ["--no", "wrangler", "deploy"]);
	spawn("npx", ["-y", "--package", "netlify-cli", "--", "netlify"]);
	spawn("npm", ["exec", "--yes", "create-thing"]);
	spawn("npm", ["init", "--yes", "vite@latest"]);
	spawn("npm", ["install", "--global", "corepack"]);
	exec("pnpm rebuild --config.confirmModulesPurge=false esbuild");
	exec("pnpm run lint");
	launcher.spawn({ command: "npx", args: ["--yes", "wrangler", "deploy"] });
	spawn("npm", ["exec", "--yes", "--", "create-thing"]);
	spawn("npx", ["--no", "--", "wrangler"]);
	/pnpm/u.exec("pnpm install");
	const pattern = /npx/u;
	pattern.exec("npx wrangler");
}

declare const record: (name: string, path: string, actions: string[]) => void;
record("pnpm", "history", ["install"]);

export function readArgs(): void {
	const Object = { freeze: (input: string[]) => [...nonInteractive(input)] };
	spawnSync("pnpm", Object.freeze(["install"]));
}
