import { ai } from "@ax-llm/ax";
import {
	parseOptimizeRequest,
	parseTrainingArtifactProgram,
	type TrainingCandidate,
} from "@hobo/core";
import { beforeEach, describe, expect, it } from "vitest";
import pact from "../contracts/pacts/training_engine_optimize.pact.json" with {
	type: "json",
};
import { createAxTrainingEngine } from "../src/index.js";
import { optimizeRequest, trajectory } from "../test/helpers.js";

const baseUrl = process.env.HOBO_TRAINING_LIVE_BASE_URL;
const model = process.env.HOBO_TRAINING_LIVE_MODEL ?? "local";
const answers: string[] = [];

function liveModel(maxTokens: number) {
	return ai({
		name: "openai",
		apiKey: "local",
		apiURL: baseUrl,
		config: { model: model as never, stream: false, maxTokens },
		options: {
			fetch: async (input, init) => {
				const response = await fetch(input, init);
				const body = await response.clone().json();
				answers.push(String(body.choices?.[0]?.message?.content ?? ""));
				return response;
			},
		},
	});
}

function artifactOf({ body }: TrainingCandidate) {
	if (body.case !== "artifact") throw new Error("expected an artifact");
	return {
		artifact: body.value,
		program: parseTrainingArtifactProgram(body.value.programJson),
	};
}

describe.skipIf(!baseUrl)(
	"optimize against a real model",
	{ timeout: 900_000 },
	() => {
		beforeEach(() => {
			answers.length = 0;
		});

		it.each(pact.interactions)(
			"$description",
			async ({ request, response }) => {
				const candidate = await createAxTrainingEngine({
					ai: liveModel(256),
					maxMetricCalls: 8,
				}).optimize(parseOptimizeRequest(request.body));
				const { id, engineId, provenance } = candidate;
				expect(answers.length).toBeGreaterThan(0);
				expect({
					id,
					engineId,
					provenance,
					artifact: artifactOf(candidate).artifact,
				}).toMatchObject(response.body);
			},
		);

		it("carries the optimized program when the model answers correctly", async () => {
			const request = optimizeRequest([
				trajectory("t1", "cannot reset password", "access", 0.95),
				trajectory("t2", "site is down", "outage", 0.97),
				trajectory("t3", "login fails with a locked account", "access", 0.93),
			]);
			const { program } = artifactOf(
				await createAxTrainingEngine({
					ai: liveModel(256),
					maxMetricCalls: 8,
				}).optimize(
					parseOptimizeRequest({
						...request,
						rubric: {
							...request.rubric,
							objective:
								"Classify the support ticket subject. The category is exactly one lowercase word: access for login or password problems, outage when a service is down, other for anything else",
						},
					}),
				),
			);
			expect(program.enginePayloadJson).not.toBe("");
			expect(program.demos).toHaveLength(3);
		});

		it("keeps the recorded demos when every answer is cut short", async () => {
			const request = optimizeRequest([
				trajectory("t1", "cannot reset password", "access", 0.95),
			]);
			const { program } = artifactOf(
				await createAxTrainingEngine({
					ai: liveModel(1),
					maxMetricCalls: 8,
				}).optimize(parseOptimizeRequest(request)),
			);
			expect(answers.length).toBeGreaterThan(0);
			expect(program).toMatchObject({
				instructions: request.rubric.objective,
				enginePayloadJson: "",
			});
			expect(program.demos).toHaveLength(1);
		});
	},
);
