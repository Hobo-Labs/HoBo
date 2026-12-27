import {
	createProvider,
	type EvaluationContext,
	LlmGrader,
	type Provider,
	resolveTargetDefinition,
} from "@agentv/core";
import type { AgentVMetric } from "../src/index.js";

export const REGION = {
	regionId: "region-classifyTicket-body",
	artifactRef: "git://repo/src/support.ts#classifyTicket",
	startOffset: 0,
	endOffset: 80,
	owner: "training-engine",
} as const;

export function trajectory(
	id: string,
	subject: string,
	category: string,
	reward: number,
) {
	return {
		id,
		traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
		run: {
			id: `run-${id}`,
			tenantId: "tenant-a",
			bindle: "bindle/support",
			agent: {
				id: "agent:support-classifier",
				principalRef:
					"spiffe://tenant-a/bindle/support/agent/support-classifier",
			},
		},
		subject: {
			method: "classifyTicket",
			contractRef: "contract://support/classification@1.0.0",
			generatedRegion: REGION,
		},
		spans: [
			{
				id: `${id}-root`,
				kind: "OPEN_INFERENCE_SPAN_KIND_CHAIN",
				name: "support.classifyTicket",
				startTime: "2026-06-25T09:00:00.000Z",
				endTime: "2026-06-25T09:00:00.120Z",
				inputsJson: JSON.stringify({ subject }),
				outputsJson: JSON.stringify({ category }),
			},
		],
		payloads: {},
		reward: {
			source: "live-eval",
			rubricRef: "rubric://support/classifier@1.0.0",
			score: reward,
		},
	};
}

export function openAiJudge(baseUrl: string, model: string): Provider {
	return createProvider(
		resolveTargetDefinition(
			{
				name: "judge",
				provider: "openai",
				base_url: "${{ JUDGE_URL }}",
				api_key: "${{ JUDGE_KEY }}",
				model: "${{ JUDGE_MODEL }}",
			},
			{ JUDGE_URL: baseUrl, JUDGE_KEY: "local", JUDGE_MODEL: model },
		),
	);
}

export function judged(
	provider: Provider,
	criteria: string,
	maxOutputTokens = 512,
): AgentVMetric {
	const grader = new LlmGrader({
		resolveGraderProvider: async () => provider,
		temperature: 0,
		maxOutputTokens,
	});
	return {
		kind: "custom",
		run: async (candidate) => {
			const { score, verdict, assertions } = await grader.evaluate({
				evalCase: { id: "judged", criteria },
				candidate,
				provider,
				attempt: 0,
				promptInputs: { question: criteria },
				now: new Date(0),
			} as EvaluationContext);
			return {
				score,
				verdict,
				assertions: assertions.map(({ text, passed }) => ({ text, passed })),
			};
		},
	};
}
