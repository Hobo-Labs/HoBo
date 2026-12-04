import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
	type AccountHome,
	HoboHomeUnavailable,
	resolveHoboHome,
} from "@hobo/core/hobo-home";

import type { CliContext } from "../types/envelope.js";
import { NoBindleError } from "./errors.js";
import { type MarkerOwner, untrustedMarker } from "./marker-trust.js";
import type { CliFlags } from "./parse.js";

const markers = [
	"hobo.bindle.json",
	"bindle.ts",
	"bindle.js",

	"src/bindle.ts",
	"src/bindle.mts",
	"src/bindle.js",
	"src/bindle.mjs",
	"dist/bindle.js",

	"app.ts",
	"app.mts",
	"app.js",
	"app.mjs",
	".hobo",
] as const;

export const CEILING_DIRECTORIES_ENV = "HOBO_CEILING_DIRECTORIES";

export interface ContextFactoryRequest {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly flags: CliFlags;
	readonly verb: string;
	readonly args: readonly string[];
	readonly requiresProject: boolean;
	readonly owner?: MarkerOwner;
	readonly warn?: (message: string) => void;
	readonly accountHome?: AccountHome;
}

interface DiscoveryOptions {
	readonly env: NodeJS.ProcessEnv;
	readonly typescriptAuthoring: boolean;
	readonly owner: MarkerOwner | undefined;
	readonly warn: (message: string) => void;
	readonly accountHome: AccountHome;
}

function processOwner(): MarkerOwner | undefined {
	const uid = process.getuid?.();
	return uid === undefined ? undefined : { uid, gid: process.getgid?.() };
}

export type ContextFactory = (
	request: ContextFactoryRequest,
) => Promise<CliContext>;

export async function defaultContextFactory(
	request: ContextFactoryRequest,
): Promise<CliContext> {
	const projectDir = await findProjectDir(request.cwd, {
		env: request.env,
		typescriptAuthoring: ["codegen", "stub", "build"].includes(request.verb),
		owner: request.owner ?? processOwner(),
		warn:
			request.warn ??
			((message: string) => process.stderr.write(`${message}\n`)),
		accountHome: request.accountHome ?? homedir,
	});
	if (request.requiresProject && !projectDir) {
		throw new NoBindleError(request.cwd, {
			monorepo: await looksLikeHoboMonorepo(request.cwd),
		});
	}

	return {
		cwd: request.cwd,
		projectDir,
		identity: null,
		clients: {
			readApi: "stub",
			runtime: "stub",
		},
	};
}

async function findProjectDir(
	startDir: string,
	options: DiscoveryOptions,
): Promise<string | null> {
	const ceilings = await ceilingDirectories(options.env);
	const userHomes = await userHoboHomes(options.env, options.accountHome);
	let current = path.resolve(startDir);
	while (true) {
		for (const marker of markers) {
			const candidate = path.join(current, marker);
			if (!(await exists(candidate))) continue;
			if (marker === ".hobo" && userHomes.has(await canonical(candidate)))
				continue;
			const untrusted = await untrustedMarker(
				current,
				candidate,
				options.owner,
			);
			if (untrusted === null) return current;
			options.warn(
				`hobo: ignoring ${candidate} as a project marker: ${untrusted}`,
			);
		}
		if (
			options.typescriptAuthoring &&
			(await exists(path.join(current, "tsconfig.json")))
		)
			return current;

		const parent = path.dirname(current);
		if (parent === current) {
			return null;
		}
		if (ceilings.has(parent) || ceilings.has(await canonical(parent))) {
			return null;
		}
		current = parent;
	}
}

async function ceilingDirectories(
	env: NodeJS.ProcessEnv,
): Promise<ReadonlySet<string>> {
	const ceilings = new Set<string>();
	for (const entry of (env[CEILING_DIRECTORIES_ENV] ?? "").split(
		path.delimiter,
	)) {
		if (entry.length === 0 || !path.isAbsolute(entry)) continue;
		ceilings.add(path.resolve(entry));
		ceilings.add(await canonical(entry));
	}
	return ceilings;
}

async function userHoboHomes(
	env: NodeJS.ProcessEnv,
	account: AccountHome,
): Promise<ReadonlySet<string>> {
	const homes = new Set<string>();
	for (const home of [
		() => resolveHoboHome(env, account),
		() => resolveHoboHome({ ...env, HOBO_HOME: undefined }, account),
	]) {
		try {
			homes.add(await canonical(home()));
		} catch (error) {
			if (!(error instanceof HoboHomeUnavailable)) throw error;
		}
	}
	return homes;
}

async function canonical(dir: string): Promise<string> {
	try {
		return await realpath(dir);
	} catch {
		return path.resolve(dir);
	}
}

async function looksLikeHoboMonorepo(startDir: string): Promise<boolean> {
	const root = path.resolve(startDir);
	return (
		(await exists(path.join(root, "pnpm-workspace.yaml"))) &&
		(await exists(path.join(root, "examples", "hello-bindle")))
	);
}

async function exists(filePath: string): Promise<boolean> {
	try {
		await access(filePath);
		return true;
	} catch {
		return false;
	}
}
