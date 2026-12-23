import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import {
	type Fact,
	type FactName,
	factLabels,
	factText,
	MODEL_PATHS_CHECKED,
	modelPaths,
} from "../src/model-paths.js";

const names = Object.keys(factLabels).filter((name): name is FactName =>
	Object.hasOwn(factLabels, name),
);
const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;

it("shows the same model facts in the README", async () => {
	const table = [
		row(["Before you pay", ...modelPaths.map(({ name }) => name)]),
		row(["---", ...modelPaths.map(() => "---")]),
		...names.map((name) =>
			row([
				factLabels[name],
				...modelPaths.map((path) => {
					const fact: Fact = path[name];
					return fact.link
						? `${factText(fact)} [${fact.link.text}](${fact.link.href})`
						: factText(fact);
				}),
			]),
		),
	].join("\n");
	const readme = await readFile(
		new URL("../README.md", import.meta.url),
		"utf8",
	);
	expect(readme).toContain(table);
	expect(readme).toContain(`read on ${MODEL_PATHS_CHECKED}`);
});
