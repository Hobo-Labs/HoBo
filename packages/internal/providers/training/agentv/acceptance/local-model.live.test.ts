import { describe, expect, it } from "vitest";
import pact from "../contracts/pacts/live_eval_grade.pact.json" with {
	type: "json",
};
import { createAgentVLiveEvalGrader } from "../src/index.js";
import { judged, openAiJudge, trajectory } from "../test/helpers.js";

const baseUrl = process.env.HOBO_TRAINING_LIVE_BASE_URL;
const model = process.env.HOBO_TRAINING_LIVE_MODEL ?? "local";
const CRITERIA =
	"The ticket says the site is down, so the category must be outage";

function grader(maxOutputTokens?: number, url = baseUrl ?? "") {
	return createAgentVLiveEvalGrader({
		rubricRef: "rubric://support/classifier@1.0.0",
		metrics: {
			categoryCorrect: judged(
				openAiJudge(url, model),
				CRITERIA,
				maxOutputTokens,
			),
			wellFormed: { kind: "is-json" },
		},
	});
}

describe.skipIf(!baseUrl)(
	"grade with a real model as the judge",
	{ timeout: 900_000 },
	() => {
		it.each(pact.interactions)(
			"$description",
			async ({ request, response }) => {
				expect(await grader().grade(request.body)).toMatchObject(response.body);
			},
		);

		it("fails a wrong category", async () => {
			const { grade, reward } = await grader().grade(
				trajectory("t2", "site is down", "access", 0.2),
			);
			expect(grade).toMatchObject({
				pass: false,
				namedScores: { wellFormed: 1 },
			});
			expect(grade.namedScores.categoryCorrect).toBeLessThan(0.8);
			expect(reward.score).toBe(grade.score);
		});

		it("refuses an answer cut short before its score", async () => {
			await expect(
				grader(4).grade(trajectory("t3", "site is down", "outage", 0.97)),
			).rejects.toThrow(/metric categoryCorrect could not grade t3/u);
		});

		it("refuses to grade when the judge is unreachable", async () => {
			await expect(
				grader(undefined, "http://127.0.0.1:9/v1").grade(
					trajectory("t4", "site is down", "outage", 0.97),
				),
			).rejects.toThrow(/metric categoryCorrect could not grade t4/u);
		});
	},
);
