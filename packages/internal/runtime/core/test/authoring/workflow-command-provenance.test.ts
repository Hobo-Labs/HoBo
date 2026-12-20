import { describe, expect, it } from "vitest";
import { isJsonObject } from "../../src/json.js";
import { createWorkflowEngine, defineWorkflow } from "../../src/workflow.js";

describe("workflow command provenance", () => {
	it("records each nested step and sleep under its actual concurrent parent", async () => {
		for (const leftDelay of [0, 1, 2, 3, 4]) {
			for (const rightDelay of [0, 1, 2, 3, 4]) {
				const engine = createWorkflowEngine();
				const wf = defineWorkflow({
					name: "nested-parents",
					async run(ctx) {
						const work = (name: string, delay: number) =>
							ctx.step(name, async () => {
								for (let i = 0; i < delay; i++) await Promise.resolve();
								await ctx.sleep(0, { label: name });
								return ctx.step(`${name}-child`, () =>
									ctx.step(`${name}-grandchild`, () => name),
								);
							});
						const values = await Promise.all([
							work("left", leftDelay),
							work("right", rightDelay),
						]);
						await ctx.step("root-after", () => null);
						return values;
					},
				});
				const result = await engine.start(wf, null);
				expect(result.result).toEqual(["left", "right"]);
				const journal = await engine.journal(result.runId);
				const steps = journal.filter(
					(event) => event.type === "run.StepScheduled",
				);
				const left = steps.find(
					(event) => isJsonObject(event.data) && event.data.name === "left",
				);
				const right = steps.find(
					(event) => isJsonObject(event.data) && event.data.name === "right",
				);
				if (
					!left ||
					!right ||
					!isJsonObject(left.data) ||
					!isJsonObject(right.data)
				)
					throw new Error("missing parent step");
				expect(left.data.parentStepIndex).toBeNull();
				expect(right.data.parentStepIndex).toBeNull();
				const child = (name: string) =>
					steps.find(
						(event) =>
							isJsonObject(event.data) && event.data.name === `${name}-child`,
					);
				expect(child("left")?.data).toMatchObject({
					parentStepIndex: left.data.index,
				});
				expect(child("right")?.data).toMatchObject({
					parentStepIndex: right.data.index,
				});
				const leftChild = child("left");
				const rightChild = child("right");
				if (
					!leftChild ||
					!rightChild ||
					!isJsonObject(leftChild.data) ||
					!isJsonObject(rightChild.data)
				)
					throw new Error("missing child step");
				const grandchild = (name: string) =>
					steps.find(
						(event) =>
							isJsonObject(event.data) &&
							event.data.name === `${name}-grandchild`,
					);
				expect(grandchild("left")?.data).toMatchObject({
					parentStepIndex: leftChild.data.index,
				});
				expect(grandchild("right")?.data).toMatchObject({
					parentStepIndex: rightChild.data.index,
				});
				expect(
					steps.find(
						(event) =>
							isJsonObject(event.data) && event.data.name === "root-after",
					)?.data,
				).toMatchObject({ parentStepIndex: null });
				const sleeps = journal.filter(
					(event) => event.type === "run.SleepScheduled",
				);
				const sleep = (name: string) =>
					sleeps.find(
						(event) => isJsonObject(event.data) && event.data.label === name,
					);
				expect(sleep("left")?.data).toMatchObject({
					parentStepIndex: left.data.index,
				});
				expect(sleep("right")?.data).toMatchObject({
					parentStepIndex: right.data.index,
				});
			}
		}
	});
});
