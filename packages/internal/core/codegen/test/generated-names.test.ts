import { describe, expect, it } from "vitest";
import { scanAmbientTrainableSources } from "../src/ambient-trainables.js";
import type { SourceModel } from "../src/engine.js";
import { buildTrainables } from "../src/trainables.js";
import { defaultCodegenLayout } from "../src/types.js";

const EMPTY_MODEL: SourceModel = {
	rawSources: {},
	resources: [],
	scopes: [],
	bindles: [],
};

function ambientWithMethod(method: string) {
	return scanAmbientTrainableSources([
		{
			file: "src/greeter.ts",
			source: `declare const trainable: ClassDecorator; @trainable export declare class Greeter { ${method}(name: string): string; }`,
		},
	]);
}

describe("names generated code declares", () => {
	it("refuses an ambient method whose const would shadow a global", () => {
		expect(() => ambientWithMethod("fetch")).toThrow(
			/method named fetch, .*a global it would shadow/u,
		);
	});

	it("refuses an ambient method named by a contextual keyword", () => {
		expect(() => ambientWithMethod("undefined")).toThrow(/a reserved word/u);
	});

	it("keeps a hostile source path inside its generated comment", () => {
		const file = "src/a*/\nprocess.exit(1);//.ts";
		const { artifact } = buildTrainables(EMPTY_MODEL, defaultCodegenLayout(), [
			{ name: "greet", file, emitted: "src/a.js" },
		]);
		const line = artifact.content
			.split("\n")
			.find((text) => text.includes("marker in"));
		expect(line).toBe(
			'// Inferred bindings for the bare "use training" marker in src/a*\\/ process.exit(1);//.ts.',
		);
		expect(artifact.content).not.toMatch(/^process\.exit/mu);
	});
});
