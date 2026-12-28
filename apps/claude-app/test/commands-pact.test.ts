import { describe, expect, it } from "vitest";
import pact from "../contracts/commands.pact.json" with { type: "json" };
import {
	type CommandCaller,
	commandInput,
	runCommand,
} from "../core/command-run.js";

type Content =
	(typeof pact.interactions)[number]["request"]["contents"]["content"];

async function run(content: Content) {
	const answers = [...content.answers];
	const calls: unknown[] = [];
	const caller: CommandCaller = {
		callTool: async (server, tool, input, options) => {
			calls.push({ server, tool, input, options });
			const answer = answers.shift();
			if (!answer) throw new Error("No answer left for this call");
			if ("error" in answer) throw answer.error;
			return answer.result;
		},
	};
	const outcome = await runCommand(
		caller,
		content.verb,
		commandInput(content.args, content.settings),
	);
	return { calls, outcome };
}

describe("Claude app commands Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, async () => {
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			expect(await run(interaction.request.contents.content)).toEqual(
				answer.contents.content,
			);
		});
});
