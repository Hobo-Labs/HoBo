import type { HoboManifest } from "@hobo/bindles";
import {
	BINDLE_MANIFEST_FILE,
	type CommandModule,
	type CommandResult,
	compileProjectManifest,
	type loadBindleDefinition,
	loadProjectManifest,
	type VerbRunInput,
} from "@hobo/commands";
import { canonicalJson } from "@hobo/core";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { resolveBrokerTarget } from "./broker-target.js";
import { cloneAsJson } from "./json.js";

type SourceBindle = NonNullable<
	Awaited<ReturnType<typeof loadBindleDefinition>>
>;

export function sourceResources(definition: SourceBindle) {
	return Object.entries(definition.resources).map(([name, { kind }]) => ({
		name,
		kind,
	}));
}

export function resourceList(definition: SourceBindle): string {
	const listed = sourceResources(definition)
		.map(({ name, kind }) => `${name} (${kind})`)
		.join(", ");
	return listed && `: ${listed}`;
}

function declared({ value }: HoboManifest) {
	const { componentHost: _host, ...app } = value;
	return canonicalJson(cloneAsJson(app));
}

export async function compiledFileNotice(
	projectDir: string,
): Promise<string | undefined> {
	const [used, compiled] = await Promise.all([
		compileProjectManifest(projectDir),
		loadProjectManifest(projectDir),
	]);
	if (compiled === null || (used && declared(used) === declared(compiled)))
		return undefined;
	return `${BINDLE_MANIFEST_FILE} does not match the source Bindle. HoBo runs the source on this computer and ignores that file. Update the file, or remove it if no cloud Yard needs it.`;
}

export async function refuseMissingSource(
	projectDir: string,
	preview: boolean,
): Promise<CommandResult> {
	const compiled = await loadProjectManifest(projectDir);
	return {
		ok: false,
		status: "no_bindle",
		code: "HOBO_UP_NO_BINDLE",
		message: `hobo up${preview ? " --what-if" : ""}: no loadable bindle in ${projectDir}${compiled ? `. ${BINDLE_MANIFEST_FILE} lists the app's resources but not the code to run, so it cannot start on this computer` : ""}`,
		remediation: [
			"Add src/bindle.ts (or dist/bindle.js) exporting a default bindle.",
			"See examples/hello-bindle for the minimal shape.",
		],
		data: {
			command: "up",
			projectDir,
			mode: "local",
			...(preview && { whatIf: true }),
		},
	};
}

export function upRunsHere(): boolean {
	try {
		return (
			resolveBrokerTarget({
				flags: {},
				hoboHome: defaultHoboHome(process.env),
			}).kind === "local"
		);
	} catch {
		return true;
	}
}

export async function previewLocalUp(
	up: CommandModule<"up">,
	input: VerbRunInput<"plan">,
): Promise<CommandResult | undefined> {
	if (!upRunsHere()) return undefined;
	const {
		target: _target,
		subcommandOptions: _options,
		...flags
	} = input.flags;
	const result = await up.run({
		...input,
		verb: "up",
		flags: {
			...flags,
			whatIf: true,
			to: null,
			rollback: false,
			home: null,
			broker: null,
			brokerUri: null,
			anonymous: false,
			temporary: false,
		},
	});
	const { whatIf: _whatIf, ...data } = result.data ?? {};
	return {
		...result,
		...(result.message !== undefined && {
			message: result.message.replace(/^hobo up(?: --what-if)?/, "hobo plan"),
		}),
		data: { ...data, command: "plan" },
	};
}
