import { expect, it } from "vitest";
import { createMachine, getNextSnapshot } from "xstate";
import { getShortestPaths } from "xstate/graph";
import { ownerAdmission, ownerStates } from "../src/owner-admission.js";

const model = createMachine({ initial: "idle", states: ownerStates });
const paths = getShortestPaths(model);
const starts = ["control", "reuse", "enroll"] as const;
const events = [...starts, "settle", "shutdown"] as const;

it("covers every owner admission state and every possible input", () => {
	expect(paths.map(({ state }) => state.value).sort()).toEqual([
		"closed",
		"controlling",
		"draining",
		"enrolling",
		"idle",
		"reusing",
	]);
	for (const { state, steps } of paths) {
		for (const type of events) {
			const send = ownerAdmission();
			for (const step of steps) {
				const event = events.find((e) => e === step.event.type);
				if (event) expect(send(event)).toBe(true);
			}
			const next = getNextSnapshot(model, state, { type }).value;
			expect(send(type)).toBe(next !== state.value);
			expect(send("control")).toBe(next === "idle");
		}
	}
});

it("admits a single operator and drains pending work without reopening", () => {
	for (const { state } of paths) {
		const ready = state.value === "idle";
		const held = ["controlling", "reusing", "enrolling"].includes(
			String(state.value),
		);
		const advance = (type: string) => getNextSnapshot(model, state, { type });
		for (const type of starts) {
			expect(advance(type).value !== state.value).toBe(ready);
		}
		const settled = advance("settle");
		expect(settled.value === "idle").toBe(ready || held);
		const stopping = advance("shutdown");
		expect(stopping.value).toBe(
			held || state.value === "draining" ? "draining" : "closed",
		);
		expect(getNextSnapshot(model, stopping, { type: "settle" }).value).toBe(
			"closed",
		);
		expect(getNextSnapshot(model, settled, { type: "shutdown" }).value).toBe(
			"closed",
		);
	}
});
