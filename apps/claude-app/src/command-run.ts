import {
	checkCallFailure,
	checkCommandReply,
	type ParsedCommandReply,
} from "./_generated/cue/claude_app/parse.js";
import type { CalledResult } from "./actions.js";

export const HOBO_SERVER = "host:hobo";

type CommandFields = {
	cwd?: string;
	camp?: string;
	args: readonly string[];
};

export type CommandInput = Readonly<CommandFields>;

type CallOptions = { cache: false; signal?: AbortSignal };

export type CommandCaller = Readonly<{
	callTool(
		server: string,
		tool: string,
		input: CommandInput,
		options?: Readonly<CallOptions>,
	): Promise<CalledResult>;
}>;

export type CommandOutcome =
	| Readonly<{ state: "done"; reply: ParsedCommandReply }>
	| Readonly<{ state: "text"; ok: boolean; text: string }>
	| Readonly<{ state: "declined" }>
	| Readonly<{ state: "stopped" }>
	| Readonly<{ state: "unavailable" }>
	| Readonly<{ state: "failed"; code: string; text: string }>;

const MAX_TEXT_RUNES = 4000;

function clip(text: string): string {
	return [...text].slice(0, MAX_TEXT_RUNES).join("");
}

function textOf(result: CalledResult): string {
	return (result.content ?? [])
		.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
		.join("\n")
		.trim();
}

function replyIn(text: string): ParsedCommandReply | undefined {
	try {
		const reply = checkCommandReply(JSON.parse(text));
		return reply.ok ? reply.value : undefined;
	} catch {
		return undefined;
	}
}

export function outcomeOf(result: CalledResult, ok: boolean): CommandOutcome {
	const text = textOf(result);
	const payload = checkCommandReply(result.payload);
	const reply = payload.ok ? payload.value : replyIn(text);
	if (reply) return { state: "done", reply };
	return {
		state: "text",
		ok,
		text: clip(text || "HoBo answered with no text."),
	};
}

export function commandInput(
	args: readonly string[],
	settings: Readonly<{ project: string; camp: string }>,
): CommandInput {
	const input: CommandFields = {
		args: [...args],
	};
	const cwd = settings.project.trim();
	const camp = settings.camp.trim();
	if (cwd !== "") input.cwd = cwd;
	if (camp !== "") input.camp = camp;
	return input;
}

export async function runCommand(
	caller: CommandCaller,
	verb: string,
	input: CommandInput,
	signal?: AbortSignal,
	server: string = HOBO_SERVER,
): Promise<CommandOutcome> {
	try {
		const options: CallOptions = { cache: false };
		if (signal) options.signal = signal;
		const result = await caller.callTool(server, verb, input, options);
		return outcomeOf(result, true);
	} catch (error) {
		const failure = checkCallFailure(error);
		const code = failure.ok ? failure.value.code : "upstream_error";
		const result = failure.ok ? failure.value.result : undefined;
		if (code === "tool_error" && result) return outcomeOf(result, false);
		if (code === "cancelled")
			return signal?.aborted ? { state: "stopped" } : { state: "declined" };
		if (code === "server_not_connected" || code === "not_in_manifest")
			return { state: "unavailable" };
		return {
			state: "failed",
			code,
			text: clip(
				(failure.ok ? failure.value.message : undefined) || "The call failed.",
			),
		};
	}
}
