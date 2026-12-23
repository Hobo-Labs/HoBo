import { CANONICAL_VERBS, type parseCliRequest } from "@hobo/commands/argv";
import {
	type CreateHoboCliOptions,
	createCommandShell,
} from "@hobo/commands/shell";

type CliRequest = Extract<
	ReturnType<typeof parseCliRequest>,
	{ request: object }
>["request"];

const VERBS: ReadonlySet<string> = new Set(
	CANONICAL_VERBS.map((verb) => verb.name),
);

const HELP_REGISTRY: NonNullable<CreateHoboCliOptions["registry"]> = {
	get: (verb) => ({
		run: async () => {
			throw new Error(`hobo ${verb} runs from the composed CLI.`);
		},
	}),
	listVerbs: () => [...VERBS],
	isImplemented: () => true,
};

export function answeredWithText(request: CliRequest): boolean {
	if (!VERBS.has(request.verb)) return true;
	return request.help && request.verb !== "ci";
}

export function runTextRequest(args: readonly string[]) {
	return createCommandShell({ registry: HELP_REGISTRY }).run(args);
}
