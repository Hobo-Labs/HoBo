import type { CommandOutcome } from "../core/command-run.js";
import type { Sampler } from "../core/compose-request.js";
import { checkSampleFailure } from "./_generated/cue/claude_app/parse.js";

const MAX_RESULT_RUNES = 8000;

function resultOf(outcome: CommandOutcome): string {
	if (outcome.state === "done") return JSON.stringify(outcome.reply, null, 1);
	if (outcome.state === "text") return outcome.text;
	return "";
}

export function explainPrompt(
	command: string,
	outcome: CommandOutcome,
): string {
	const result = [...resultOf(outcome)].slice(0, MAX_RESULT_RUNES).join("");
	return [
		"You help an operator read the output of the HoBo hosting CLI.",
		`They ran \`${command}\` and HoBo answered with the result below.`,
		"In at most four short sentences of plain text, say what it means for them.",
		"Then, on its own line, name the single most useful next hobo command, if there is one.",
		"Do not use Markdown headings, lists or code fences. Do not invent values the result does not contain.",
		"",
		"Result:",
		result,
	].join("\n");
}

export async function explainOutcome(
	sample: Sampler,
	command: string,
	outcome: CommandOutcome,
): Promise<string> {
	try {
		const { text } = await sample(explainPrompt(command, outcome), {
			modelTier: "quick",
		});
		return text.trim() || "Claude had nothing to add.";
	} catch (error) {
		const failure = checkSampleFailure(error);
		return failure.ok && failure.value.code === "cancelled"
			? "You stopped Claude before it answered."
			: "Claude could not explain this result right now.";
	}
}
