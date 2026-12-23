import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { pinSnapshotInputs, type SnapshotInputs } from "./snapshot-inputs.js";

export const COMPONENTIZE_JS_SPECIFIER = "@bytecodealliance/componentize-js";

export interface StarlingMonkeyInput {
	readonly workspace: string;
	readonly sourcePath: string;
	readonly witSource: string;
	readonly worldName: string;
	readonly disableFeatures: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly snapshot: SnapshotInputs;
}

interface IsolatedBuild {
	readonly toolchain: string;
	readonly epochMilliseconds: number;
	readonly output: string;
	readonly options: {
		readonly sourcePath: string;
		readonly engine: string;
		readonly witWorld: string;
		readonly worldName: string;
		readonly disableFeatures: readonly string[];
		readonly env: Readonly<Record<string, string>>;
	};
}

interface IsolatedRuntime {
	readonly childProcess: {
		spawnSync: (
			command: string,
			args: readonly string[],
			options: { readonly input: string },
		) => object;
	};
	readonly syncBuiltinESMExports: () => void;
	readonly writeFile: (path: string, bytes: Uint8Array) => Promise<void>;
	readonly load: (url: string) => Promise<{
		componentize: (
			options: IsolatedBuild["options"],
		) => Promise<{ component: Uint8Array }>;
	}>;
}

export async function compileStarlingMonkey(
	input: StarlingMonkeyInput,
): Promise<Uint8Array> {
	const toolchain = import.meta.resolve(COMPONENTIZE_JS_SPECIFIER);
	const engine = join(input.workspace, "engine.wasm");
	const output = join(input.workspace, "component.wasm");
	await writeFile(
		engine,
		pinSnapshotInputs(
			await readFile(
				new URL("../lib/starlingmonkey_embedding.wasm", toolchain),
			),
			input.snapshot,
			"componentize.wizer",
		),
	);
	const build: IsolatedBuild = {
		toolchain,
		epochMilliseconds: input.snapshot.clockSeconds * 1000,
		output,
		options: {
			sourcePath: input.sourcePath,
			engine,
			witWorld: input.witSource,
			worldName: input.worldName,
			disableFeatures: input.disableFeatures,
			env: input.env,
		},
	};
	await promisify(execFile)(
		process.execPath,
		["--input-type=module", "--eval", isolatedScript(build)],
		{
			cwd: input.workspace,
			maxBuffer: Number.POSITIVE_INFINITY,
			env: {
				...process.env,
				NODE_OPTIONS: "",
				TMPDIR: input.workspace,
				TMP: input.workspace,
				TEMP: input.workspace,
			},
		},
	).catch((error: Error & { stderr?: string }) => {
		throw new Error(
			`componentize.real.compile_failed: ${error.stderr?.trim() || error.message}`,
		);
	});
	return new Uint8Array(await readFile(output));
}

function isolatedScript(build: IsolatedBuild): string {
	return `
import childProcess from "node:child_process";
import { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
await (${buildIsolated.toString()})(${JSON.stringify(build)}, {
	childProcess,
	syncBuiltinESMExports,
	writeFile,
	load: (url) => import(url),
}).catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
`;
}

async function buildIsolated(
	build: IsolatedBuild,
	{ childProcess, load, syncBuiltinESMExports, writeFile }: IsolatedRuntime,
): Promise<void> {
	Date.now = () => build.epochMilliseconds;
	const spawn = childProcess.spawnSync;
	childProcess.spawnSync = (command, args, options) => {
		const paths =
			/^--initializer-script-path (.+)\/initializer\.js --strip-path-prefix .+\/ (.+)$/u.exec(
				options.input,
			);
		if (!paths)
			throw new Error("unexpected StarlingMonkey initializer arguments");
		const [, sources, entry] = paths;
		return spawn(
			command,
			args.map((arg) =>
				arg === `--dir=${sources}` ? `--mapdir=/initializer::${sources}` : arg,
			),
			{
				...options,
				input: `--initializer-script-path /initializer/initializer.js --strip-path-prefix / ${entry}`,
			},
		);
	};
	syncBuiltinESMExports();
	const { componentize } = await load(build.toolchain);
	const { component } = await componentize(build.options);
	await writeFile(build.output, component);
}
