import { createWidgetLibrary } from "@hobo/ui-widgets";
import { describe, expect, it } from "vitest";
import pact from "../contracts/compose.pact.json" with { type: "json" };
import { requestDashboard, type Sampler } from "../src/index.js";

const library = createWidgetLibrary(() => new Map());

type Scripted =
	(typeof pact.interactions)[number]["request"]["contents"]["content"];

function scriptedSampler(content: Scripted): Sampler & { prompts: string[] } {
	const prompts: string[] = [];
	const sampler = async (input: string) => {
		prompts.push(input);
		const repair = "repair" in content ? content.repair : undefined;
		if (prompts.length > 1 && repair) return repair;
		if ("answer" in content && content.answer) return content.answer;
		throw "failure" in content ? content.failure : "no answer";
	};
	return Object.assign(sampler, { prompts });
}

describe("Claude app compose Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, async () => {
			const content = interaction.request.contents.content;
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			const sampler = scriptedSampler(content);
			const outcome = await requestDashboard(
				sampler,
				library,
				content.request,
				{
					sources: content.servedTools,
					...("commandTools" in content
						? { commands: content.commandTools }
						: undefined),
				},
			);
			const observed =
				outcome.kind === "composed"
					? outcome.composition.ok
						? {
								kind: outcome.kind,
								ok: true,
								widgetIds: outcome.composition.dashboard.widgets.map(
									(widget) => widget.id,
								),
								samples: sampler.prompts.length,
							}
						: {
								kind: outcome.kind,
								ok: false,
								problems: outcome.composition.problems,
								samples: sampler.prompts.length,
							}
					: { ...outcome, samples: sampler.prompts.length };
			expect(observed).toEqual(answer.contents.content);
			for (const prompt of sampler.prompts.slice(1))
				expect(prompt).toContain(
					"HoBo refused it for these problems:\n\n- unavailable:",
				);
		});
});
