import type { JsonValue } from "@hobo/core";
import type {
	CommandRunInput,
	VerbFlags,
	VerbRunInput,
	VerbSubcommandOptions,
} from "../src/index.js";

type Handler<Input> = (input: Input) => void;

export function readsOnlyWhatTheVerbDeclares(
	up: VerbFlags<"up">,
	down: VerbFlags<"down">,
	access: VerbFlags<"access">,
	login: VerbFlags<"login">,
	replay: VerbFlags<"replay">,
	upOrPlan: VerbFlags<"up" | "plan">,
	request: VerbSubcommandOptions<"access", "request">,
) {
	return [
		up.to,
		up.json,
		up.rotateAccess === true,
		down.whatIf,
		down.recovery?.length,
		down.delete,
		access.subcommandOptions?.env?.trim(),
		login.subcommandOptions?.setup === true,
		upOrPlan.mode,
		request.from,
		request.tenant,
		// @ts-expect-error
		up.hold,
		// @ts-expect-error
		up.recovery,
		// @ts-expect-error
		down.rotateAccess,
		// @ts-expect-error
		down.force,
		// @ts-expect-error
		access.env,
		// @ts-expect-error
		access.subcommandOptions?.scopes,
		// @ts-expect-error
		login.setup,
		// @ts-expect-error
		replay.subcommandOptions?.id,
		// @ts-expect-error
		upOrPlan.anonymous,
		// @ts-expect-error
		request.approver,
	];
}

export function declaredFlagsStayTyped(
	access: VerbFlags<"access">,
	bag: (flags: Readonly<Record<string, JsonValue | undefined>>) => void,
	options: (flags: Readonly<Record<string, string | undefined>>) => void,
): void {
	// @ts-expect-error
	bag(access);
	// @ts-expect-error
	options(access.subcommandOptions ?? {});
}

export function handlersAreRegisteredByVerb(
	dispatched: CommandRunInput,
	up: Handler<VerbRunInput<"up">>,
	everyFlag: Handler<CommandRunInput>,
): readonly Handler<VerbRunInput<"plan">>[] {
	up(dispatched);
	return [
		(input) => input.flags.mode,
		// @ts-expect-error
		up,
		// @ts-expect-error
		everyFlag,
	];
}
