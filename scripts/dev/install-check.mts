import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { commandForPlatform } from "../lib/env.ts";
import {
	listPackageDirs,
	readWorkspaceMap,
} from "../lib/workspace-packages.mts";

const state = "node_modules/.pnpm-workspace-state-v1.json";
const lifecycle = [
	"pnpm:devPreinstall",
	"preinstall",
	"install",
	"postinstall",
	"prepublish",
	"preprepare",
	"postprepare",
];

export function installDigest(root: string): string | undefined {
	try {
		const hash = createHash("sha256");
		hash.update(
			JSON.stringify([
				root,
				process.version,
				process.platform,
				process.arch,
				process.env.NODE_ENV,
				process.env.npm_config_store_dir,
			]),
		);
		hash.update(readFileSync(import.meta.filename));
		hash.update(
			readFileSync(new URL("../lib/workspace-packages.mts", import.meta.url)),
		);
		const add = (file: string) => {
			const bytes = readFileSync(join(root, file));
			hash.update(JSON.stringify([file, bytes.length])).update(bytes);
			return bytes;
		};
		const lock = add("pnpm-lock.yaml");
		if (!lock.equals(add("node_modules/.pnpm/lock.yaml"))) return;
		add("pnpm-workspace.yaml");
		add("node_modules/.modules.yaml");
		if (JSON.parse(add(state).toString()).filteredInstall) return;
		for (const config of [".npmrc", ".pnpmfile.cjs", "pnpmfile.cjs"]) {
			if (existsSync(join(root, config))) return;
		}
		for (const dir of ["", ...listPackageDirs(root)]) {
			const manifest = JSON.parse(add(join(dir, "package.json")).toString());
			if (lifecycle.some((name) => manifest.scripts?.[name])) return;
			if (dir && manifest.scripts?.prepare) return;
			if (!dir) {
				if (!manifest.scripts?.prepare) return;
				for (const patch of Object.values(
					readWorkspaceMap(root, "patchedDependencies"),
				))
					add(patch);
			}
			const modules = join(dir, "node_modules");
			for (const name of Object.keys({
				...manifest.dependencies,
				...manifest.devDependencies,
				...manifest.optionalDependencies,
			})) {
				const link = join(modules, name);
				if (
					manifest.optionalDependencies?.[name] &&
					!existsSync(join(root, link))
				)
					continue;
				hash.update(JSON.stringify([link, readlinkSync(join(root, link))]));
				add(join(link, "package.json"));
			}
			const bin = join(modules, ".bin");
			if (!existsSync(join(root, bin))) continue;
			for (const name of readdirSync(join(root, bin)).sort()) {
				const file = join(bin, name);
				hash.update(String(statSync(join(root, file)).mode));
				add(file);
			}
		}
		return hash.digest("hex");
	} catch {
		return undefined;
	}
}

function run(command: string, args: string[]) {
	const invocation = commandForPlatform(command, args);
	const result = spawnSync(invocation.command, invocation.args, {
		stdio: "inherit",
	});
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}

function install(args: string[]) {
	const root = process.cwd();
	const directory =
		process.env.HOBO_INSTALL_CACHE_DIR ??
		join(root, "node_modules/.cache/hobo-install");
	const stamp = join(directory, "frozen.sha256");
	const eligible = args.length === 0 && !process.env.npm_config_ignore_scripts;
	const previous =
		eligible && existsSync(stamp) ? installDigest(root) : undefined;
	const reuse =
		previous !== undefined && readFileSync(stamp, "utf8") === previous;
	rmSync(stamp, { force: true });
	run("pnpm", [
		"install",
		"--frozen-lockfile",
		"--config.confirmModulesPurge=false",
		reuse ? "--optimistic-repeat-install" : "--no-optimistic-repeat-install",
		...args,
	]);
	if (!eligible) return;
	const current = installDigest(root);
	if (reuse) {
		if (previous !== current) return;
		run(process.execPath, ["--run", "prepare"]);
	}
	if (!current) return;
	mkdirSync(directory, { recursive: true });
	const temp = `${stamp}.${process.pid}.tmp`;
	writeFileSync(temp, current);
	renameSync(temp, stamp);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	install(process.argv.slice(2));
