import { readFileSync } from "node:fs";
import { create, toJson } from "@bufbuild/protobuf";
import type { AgentPrincipal } from "@hobo/agents-acp";
import type { JsonValue } from "@hobo/core/json";
import { expect, it } from "vitest";
import {
	type SweTask,
	SweTaskRunResultSchema,
} from "../src/_generated/swe_task_pb.js";
import {
	createTranscriptAgent,
	type GoldenTranscriptStep,
	runSweTask,
} from "../src/index.js";

type Interaction = {
	readonly description: string;
	readonly request: {
		readonly input: {
			readonly connector: string;
			readonly principal: AgentPrincipal;
			readonly task: SweTask;
			readonly session: {
				readonly sessionId: string;
				readonly transcript: readonly GoldenTranscriptStep[];
			};
		};
	};
	readonly response: JsonValue;
};

const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		new URL("../contracts/swe-task-session.pact.json", import.meta.url),
		"utf8",
	),
);

it.each(pact.interactions)("$description", async ({ request, response }) => {
	const { session, ...input } = request.input;
	const { report, sandboxReport, facts } = await runSweTask({
		...input,
		agent: (client) =>
			createTranscriptAgent(session.sessionId, session.transcript, client),
	});
	const result = create(SweTaskRunResultSchema, {
		report,
		sandboxReport,
		factKinds: facts.map(({ type }) => type),
	});
	expect(
		toJson(SweTaskRunResultSchema, result, { alwaysEmitImplicit: true }),
	).toEqual(response);
});
