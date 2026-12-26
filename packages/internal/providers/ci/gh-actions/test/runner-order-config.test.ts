import { readFileSync } from "node:fs";
import { join } from "node:path";
import { machineForJob } from "@hobo/ci-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseCiProjectConfig } from "../src/project-config.js";
import { ciProjectJsonSchema } from "../src/project-schema.js";
import { DEFAULT_RUNNER_ORDER } from "../src/runner-order-catalog.js";
import {
	parseCiRunnerOrder,
	RunnerOrderDocumentSchema,
} from "../src/runner-order-config.js";

const example = z
	.record(z.string(), z.json())
	.parse(
		JSON.parse(
			readFileSync(
				join(import.meta.dirname, "../examples/project/ci.json"),
				"utf8",
			),
		),
	);

const project = (runnerOrder: string | undefined): string =>
	JSON.stringify(
		runnerOrder === undefined
			? example
			: { ...example, runnerOrder: z.json().parse(JSON.parse(runnerOrder)) },
	);

describe("committed runner order", () => {
	it("is the default when the project file has none", () => {
		expect(parseCiRunnerOrder(project(undefined))).toEqual({
			order: DEFAULT_RUNNER_ORDER,
			source: "default",
			problem: "",
		});
	});

	it("reads a committed order", () => {
		const committed = parseCiRunnerOrder(
			project(
				'{"steps":[{"key":"machine"},{"key":"github","minutesLimitPercent":80},{"key":"depot","spendLimitUsd":50}],"autoSizeVcpus":4}',
			),
		);
		expect(committed.source).toBe("committed");
		expect(committed.problem).toBe("");
		expect(committed.order?.steps.map((step) => step.key)).toEqual([
			"machine",
			"github",
			"depot",
		]);
		expect(committed.order?.autoSizeVcpus).toBe(4);
	});

	it("returns no order and says why when the committed order is broken", () => {
		const duplicated = parseCiRunnerOrder(
			project('{"steps":[{"key":"machine"},{"key":"machine"}]}'),
		);
		expect(duplicated.source).toBe("invalid");
		expect(duplicated.order).toBeUndefined();
		expect(duplicated.problem).toContain(
			"the machine step appears more than once",
		);
		expect(parseCiRunnerOrder(project('{"steps":[]}')).problem).toContain(
			"at least one step",
		);
		expect(parseCiRunnerOrder(project('"fleet-first"')).problem).not.toBe("");
	});

	it.each([
		"null",
		'{"steps":null}',
		'{"steps":[{"key":"github","minutesLimitPercent":null}]}',
		'{"steps":[{"key":"github","minutesLimitPercent":0}]}',
		'{"steps":[{"key":"depot","spendLimitUsd":null}]}',
		'{"steps":[{"key":"depot","spendLimitUsd":0}]}',
		'{"steps":[{"key":"github"}],"autoSizeVcpus":0}',
		'{"steps":[{"key":"github"}],"retry":null}',
		'{"steps":[{"key":"github"}],"retry":{"runner":"any","max":0}}',
	])("applies the editor schema to null and zero values: %s", (order) => {
		const parsed = parseCiRunnerOrder(project(order));
		expect(parsed.source).toBe("invalid");
		expect(parsed.order).toBeUndefined();
		expect(parsed.problem).not.toBe("");
		expect(RunnerOrderDocumentSchema.safeParse(JSON.parse(order)).success).toBe(
			false,
		);
	});

	it("never throws or supplies a fallback order for a file that is not JSON", () => {
		expect(parseCiRunnerOrder("{not json")).toEqual({
			order: undefined,
			source: "invalid",
			problem: "the project file is not JSON",
		});
		expect(parseCiRunnerOrder("[]").source).toBe("invalid");
		expect(parseCiRunnerOrder("[]").order).toBeUndefined();
	});

	it.each(["[]", "null", "42", '"project"'])(
		"refuses a project document that is not an object: %s",
		(json) => {
			expect(parseCiRunnerOrder(json).problem).toBe(
				"the project file is not a JSON object",
			);
		},
	);

	it("is part of the project document: a valid order parses, a broken one fails the file", () => {
		expect(
			parseCiProjectConfig(project('{"steps":[{"key":"github"}]}')),
		).toEqual(parseCiProjectConfig(project(undefined)));
		expect(() =>
			parseCiProjectConfig(
				project('{"steps":[{"key":"github"},{"key":"github"}]}'),
			),
		).toThrow();
		expect(() =>
			parseCiProjectConfig(project('{"steps":[{"key":"buildjet"}]}')),
		).toThrow();
	});

	it("gives the schema's own rules the same answer as the parser", () => {
		const accepts = (order: z.infer<ReturnType<typeof z.json>>): boolean =>
			RunnerOrderDocumentSchema.safeParse(order).success;
		expect(accepts({ steps: [{ key: "runs-on" }] })).toBe(true);
		expect(
			accepts({ steps: [{ key: "machine", minutesLimitPercent: 50 }] }),
		).toBe(false);
		expect(accepts({ steps: [{ key: "github", spendLimitUsd: 50 }] })).toBe(
			false,
		);
		expect(accepts({ steps: [{ key: "github" }], autoSizeVcpus: 3 })).toBe(
			false,
		);
		expect(
			accepts({
				steps: [{ key: "github" }],
				retry: { enabled: true, runner: "same", max: 2 },
			}),
		).toBe(true);
		expect(accepts({ steps: [{ key: "github" }], extra: true })).toBe(false);
	});

	it("is described by the editor schema", () => {
		const schema = JSON.stringify(ciProjectJsonSchema());
		expect(schema).toContain('"runnerOrder"');
		expect(schema).toContain('"minutesLimitPercent"');
		expect(schema).toContain('"spendLimitUsd"');
	});
});

describe("provider-neutral workflow machines", () => {
	const linux = {
		requirements: {
			labels: { vcpus: "4", memoryGb: "16", arch: "x64", os: "linux" },
		},
		unknown: "probe",
	};
	const ref = { $ref: "#/definitions/machines/linux" };
	const manifest = {
		definitions: { machines: { linux } },
		machine: ref,
		jobs: { "build (arm)": { machine: { arch: "arm64", vcpus: 8 } } },
	};
	it("lowers named Bindle requirements and exact job overrides without naming any provider", () => {
		const parsed = parseCiRunnerOrder(JSON.stringify(manifest));
		expect(parsed.problem).toBe("");
		expect(parsed.order?.machine).toMatchObject({
			vcpus: 4,
			memoryGb: 16,
			os: "linux",
			arch: "x64",
			unknown: "probe",
		});
		expect(parsed.order?.jobMachines["build (arm)"]).toMatchObject({
			arch: "arm64",
			vcpus: 8,
		});
		expect(parsed.order?.jobMachines["build (arm)"]?.memoryGb).toBeUndefined();
		expect(parsed.order?.steps.some((step) => step.key === "jog")).toBe(true);
		const policy = { steps: [{ key: "depot" }] };
		const explicit = parseCiRunnerOrder(
			JSON.stringify({ ...manifest, runnerOrder: policy }),
		);
		expect(explicit.order?.steps.map((s) => s.key)).toEqual(["depot"]);
		expect(explicit.order?.machine).toEqual(parsed.order?.machine);
		expect(
			parseCiProjectConfig(
				JSON.stringify({
					...example,
					...manifest,
					definitions: {
						...z.record(z.string(), z.json()).parse(example.definitions ?? {}),
						...manifest.definitions,
					},
				}),
			),
		).toEqual(parseCiProjectConfig(project(undefined)));
	});
	it.each([
		{ machine: ref },
		{ machine: { $ref: "https://example.org/machine" } },
		{ machine: { requirements: { labels: { provider: "jog", vcpus: "4" } } } },
		{ machine: { requirements: { labels: { vcpus: "4cores" } } } },
		{ machine: { requirements: { labels: { memoryGb: "0" } } } },
		{ machine: { requirements: { labels: { vcpus: "4" }, require: ["gpu"] } } },
		{
			machine: { vcpus: 4 },
			runnerOrder: { steps: [{ key: "github" }], machine: { vcpus: 2 } },
		},
		{ jobs: { build: { machine: ref } } },
		{ jobs: { build: { machine: { unknown: "probe" } } } },
		{
			machine: { vcpus: 2 },
			jobs: { constructor: { machine: { arch: "x64" } } },
		},
	])("rejects invalid or ambiguous manifest %j", (input) => {
		expect(parseCiRunnerOrder(JSON.stringify(input)).source).toBe("invalid");
		expect(() =>
			parseCiProjectConfig(JSON.stringify({ ...example, ...input })),
		).toThrow();
	});
});
it("keeps jobs with the same display name independent across workflow paths", () => {
	const file = JSON.stringify({
		machine: { vcpus: 2 },
		jobs: { build: { machine: { vcpus: 4 } } },
		workflows: {
			".github/workflows/docs.yml": { machine: { vcpus: 8 } },
			".github/workflows/release.yaml": {
				jobs: { build: { machine: { vcpus: 16 } } },
			},
		},
	});
	expect(parseCiRunnerOrder(file).source).toBe("invalid");
	expect(
		parseCiRunnerOrder(file, ".github/workflows/docs.yml").order?.machine
			?.vcpus,
	).toBe(8);
	expect(
		parseCiRunnerOrder(file, ".github/workflows/docs.yml").order?.jobMachines
			.build,
	).toBeUndefined();
	expect(
		parseCiRunnerOrder(file, ".github/workflows/release.yaml").order
			?.jobMachines.build?.vcpus,
	).toBe(16);
	expect(
		parseCiRunnerOrder(file, ".github/workflows/tests.yml").order?.jobMachines
			.build?.vcpus,
	).toBe(4);
	expect(
		parseCiRunnerOrder('{"machine":{"vcpus":4},"machine":{"vcpus":2}}').source,
	).toBe("invalid");
});

it("does not widen the default order for an unrelated job", () => {
	const project = JSON.stringify({
		jobs: { build: { machine: { vcpus: 4 } } },
	});
	expect(parseCiRunnerOrder(project, undefined, "").source).toBe("invalid");
	expect(parseCiRunnerOrder(project, undefined, "lint").order).toBe(
		DEFAULT_RUNNER_ORDER,
	);
	expect(parseCiRunnerOrder(project, undefined, "build").source).toBe(
		"committed",
	);
});

it("matches the manifest precedence oracle across all scope combinations", () => {
	const path = ".github/workflows/ci.yml";
	for (let mask = 0; mask < 16; ++mask) {
		const project = JSON.stringify({
			machine: mask & 1 ? { vcpus: 1 } : undefined,
			jobs: mask & 2 ? { build: { machine: { vcpus: 2 } } } : undefined,
			workflows: {
				[path]: {
					machine: mask & 4 ? { vcpus: 4 } : undefined,
					jobs: {
						verify: { machine: { vcpus: 32 } },
						build: mask & 8 ? { machine: { vcpus: 8 } } : undefined,
					},
				},
			},
		});
		for (const workflow of [path, ".github/workflows/other.yml"]) {
			const applicable = workflow === path ? mask : mask & 3;
			const expected = [8, 4, 2, 1].find((bit) => applicable & bit);
			const { order, problem } = parseCiRunnerOrder(project, workflow);
			expect(problem).toBe("");
			expect(order && machineForJob(order, "build")?.vcpus).toBe(expected);
		}
	}
});
