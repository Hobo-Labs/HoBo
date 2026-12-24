import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	parseOptimizeRequest,
	parseTrainingArtifactProgram,
	TrainingEngineParseError,
} from "@hobo/core";
import { expect, test } from "vitest";
import pact from "../contracts/pacts/training_engine_optimize.pact.json" with {
	type: "json",
};

import { createAxTrainingEngine } from "../src/index.js";
import {
	mockModel,
	optimizeRequest,
	trajectory,
	tunableModel,
} from "./helpers.js";

const TRAJECTORIES = [
	trajectory("t1", "cannot reset password", "access", 0.95),
	trajectory("t2", "site is down", "outage", 0.97),
	trajectory("t3", "weird gibberish", "other", 0.2),
];

test("optimize returns a provenance-pinned artifact candidate", async () => {
	const engine = createAxTrainingEngine({
		ai: mockModel("access"),
		maxMetricCalls: 8,
	});

	const candidate = await engine.optimize(
		// SAFETY: test fixture is a wire-shaped OptimizeRequest; the engine re-parses.
		optimizeRequest(TRAJECTORIES) as never,
	);

	assert.equal(candidate.body.case, "artifact");
	if (candidate.body.case !== "artifact") return;
	const artifact = candidate.body.value;
	assert.equal(artifact.engineId, engine.engineId);
	assert.equal(artifact.methodRef, "classifyTicket");
	assert.match(artifact.engineVersion, /^\d+\.\d+\.\d+/);

	// The program is the platform-normalized shape; only high-reward
	// trajectories (t1, t2) qualify as demos.
	const program = parseTrainingArtifactProgram(artifact.programJson);
	assert.equal(program.demos.length, 2);

	assert.equal(candidate.provenance?.trajectoryHashes.length, 3);
	assert.equal(
		candidate.provenance?.rubricRef,
		"rubric://support/classifier@1.0.0",
	);
});

test.each(pact.interactions)("$description", async ({ request, response }) => {
	const engine = createAxTrainingEngine({
		ai: mockModel("access"),
		maxMetricCalls: 8,
	});
	const { id, engineId, provenance, body } = await engine.optimize(
		parseOptimizeRequest(request.body),
	);
	assert.equal(body.case, "artifact");
	expect({ id, engineId, provenance, artifact: body.value }).toMatchObject(
		response.body,
	);
});

test("optimize is deterministic for the same request (stable provenance)", async () => {
	const engine = createAxTrainingEngine({
		ai: mockModel("access"),
		maxMetricCalls: 8,
	});
	const first = await engine.optimize(
		// SAFETY: test fixture is a wire-shaped OptimizeRequest; the engine re-parses.
		optimizeRequest(TRAJECTORIES) as never,
	);
	const second = await engine.optimize(
		// SAFETY: test fixture is a wire-shaped OptimizeRequest; the engine re-parses.
		optimizeRequest(TRAJECTORIES) as never,
	);
	assert.deepEqual(
		JSON.parse(JSON.stringify(first.provenance)),
		JSON.parse(JSON.stringify(second.provenance)),
	);
	assert.equal(first.id, second.id);
});

test("the artifact carries the text the optimizer tuned", async () => {
	const tuned = "Name the queue that owns the ticket.";
	const candidate = await createAxTrainingEngine({
		ai: tunableModel(tuned),
		maxMetricCalls: 200,
	}).optimize(
		parseOptimizeRequest(
			optimizeRequest([
				trajectory("t1", "cannot reset password", "access", 0.95),
				trajectory("t2", "site is down", "outage", 0.97),
				trajectory("t3", "password expired", "access", 0.95),
				trajectory("t4", "api is down", "outage", 0.97),
			]),
		),
	);
	assert.equal(candidate.body.case, "artifact");
	if (candidate.body.case !== "artifact") return;
	const { instructions } = parseTrainingArtifactProgram(
		candidate.body.value.programJson,
	);
	expect(instructions).toContain(tuned);
});

test("an untuned program keeps the rubric objective verbatim", async () => {
	const request = optimizeRequest([
		trajectory("t1", "cannot reset password", "access", 0.95),
		trajectory("t2", "password expired", "access", 0.95),
	]);
	const objective = 'extract \\d+ digits from "quoted" text';
	const { body } = await createAxTrainingEngine({
		ai: mockModel("access"),
		maxMetricCalls: 8,
	}).optimize(
		parseOptimizeRequest({
			...request,
			rubric: { ...request.rubric, objective },
		}),
	);
	assert.equal(body.case, "artifact");
	if (body.case !== "artifact") return;
	const program = parseTrainingArtifactProgram(body.value.programJson);
	assert.notEqual(program.enginePayloadJson, "");
	assert.equal(program.instructions, objective);
});

test("the teacher model proposes the tuned text when one is configured", async () => {
	const tuned = "Name the queue that owns the ticket.";
	const { body } = await createAxTrainingEngine({
		ai: tunableModel(tuned, { proposes: false }),
		teacherAI: tunableModel(tuned),
		maxMetricCalls: 200,
	}).optimize(
		parseOptimizeRequest(
			optimizeRequest([
				trajectory("t1", "cannot reset password", "access", 0.95),
				trajectory("t2", "site is down", "outage", 0.97),
				trajectory("t3", "password expired", "access", 0.95),
				trajectory("t4", "api is down", "outage", 0.97),
			]),
		),
	);
	assert.equal(body.case, "artifact");
	if (body.case !== "artifact") return;
	const { instructions } = parseTrainingArtifactProgram(body.value.programJson);
	expect(instructions).toContain(tuned);
});

test("optimize parses its boundary and rejects malformed requests", async () => {
	const engine = createAxTrainingEngine({ ai: mockModel("access") });
	await assert.rejects(
		// SAFETY: empty requestId is the malformed-input case; the engine re-parses.
		engine.optimize({ requestId: "" } as never),
		TrainingEngineParseError,
	);
});

test("the engine version constant matches the installed ax package", () => {
	const installedJson: { version?: string } = JSON.parse(
		readFileSync(
			new URL("../node_modules/@ax-llm/ax/package.json", import.meta.url),
			"utf8",
		),
	);
	const installed = { version: String(installedJson.version ?? "") };
	// AX_ENGINE_VERSION is engine-internal; it surfaces on every artifact.
	// Re-derive it from an emitted candidate to avoid exporting the constant.
	return createAxTrainingEngine({ ai: mockModel("access"), maxMetricCalls: 4 })
		.optimize(
			// SAFETY: test fixture is a wire-shaped OptimizeRequest; the engine re-parses.
			optimizeRequest(TRAJECTORIES) as never,
		)
		.then((candidate) => {
			assert.equal(candidate.body.case, "artifact");
			if (candidate.body.case === "artifact") {
				assert.equal(candidate.body.value.engineVersion, installed.version);
			}
		});
});
