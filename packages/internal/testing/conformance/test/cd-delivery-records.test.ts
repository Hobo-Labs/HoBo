import { describe, expect, it } from "vitest";
import {
	CD_FREIGHT_SUBJECT,
	type DeliveryModuleLike,
	type PipelineNodeLike,
	runDeliveryRecordsConformance,
} from "../src/index.js";

function node(
	name: string,
	fromNodes: readonly string[],
	fromSources: readonly string[] = [],
): PipelineNodeLike {
	return {
		name,
		campIds: ["camp-a"],
		placement: "",
		fromNodes,
		fromSources,
		windows: [],
		strategy: 1,
		stagePercents: [],
		policyMode: 0,
	};
}

function moduleWith(nodes: readonly PipelineNodeLike[]): DeliveryModuleLike {
	return {
		sources: [{ name: "registry", subscriptions: [] }],
		publishers: [],
		windows: [],
		pipelines: [{ name: "release", subject: CD_FREIGHT_SUBJECT.BINDLE, nodes }],
	};
}

describe("delivery records upstream graph", () => {
	it("passes a pipeline whose node names are unique", async () => {
		const report = await runDeliveryRecordsConformance(
			"unique",
			moduleWith([node("build", [], ["registry"]), node("prod", ["build"])]),
		);
		expect(report.failures).toEqual([]);
	});

	it("refuses to judge the graph of a pipeline that repeats a node name", async () => {
		const report = await runDeliveryRecordsConformance(
			"repeated",
			moduleWith([
				node("prod", ["prod"]),
				node("build", [], ["registry"]),
				node("prod", ["build"]),
			]),
		);
		expect(report.assertions.nodeNamesAreUnique).toBe("fail");
		expect(report.assertions.graphIsAcyclic).toBe("fail");
		expect(
			report.failures.find((failure) => failure.assertion === "graphIsAcyclic")
				?.detail,
		).toBe(
			"pipeline release repeats node name prod, so its upstream graph is ambiguous",
		);
	});
});
