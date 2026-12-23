import { rootUnitPatterns } from "./unit-test-selection.ts";

export const TEST_CATEGORIES = {
	unit: rootUnitPatterns,
	scripts: [":(glob)scripts/test/*.test.ts"],
	"contract-consumer": [
		"packages/internal/runtime/*/contracts/consumer/*test.ts",
		"packages/**/*.contract.test.ts",
		"test/*contract*.test.ts",
	],
	chaos: [
		"packages/**/test/*chaos*.test.ts",
		"tools/provider-conformance/test/*chaos*.test.ts",
		"examples/cd-*/test/*chaos*.test.ts",
	],
} satisfies Readonly<Record<string, string[]>>;

export type TestCategory = keyof typeof TEST_CATEGORIES;

export function isTestCategory(name: string): name is TestCategory {
	return Object.hasOwn(TEST_CATEGORIES, name);
}

export type WholeCategory = Readonly<{
	scope: "whole";
	category: TestCategory;
}>;

export type ChangedFiles = Readonly<{
	scope: "changed";
	category: TestCategory;
	files: ReadonlySet<string>;
}>;

export type TestRequest = WholeCategory | ChangedFiles;

type Tests = Readonly<{
	kind: "tests";
	files: readonly [string, ...string[]];
}>;
type Empty = Readonly<{ kind: "empty"; category: TestCategory }>;
type Unchanged = Readonly<{ kind: "unchanged"; category: TestCategory }>;

export type WholeSelection = Tests | Empty;
export type ChangedSelection = WholeSelection | Unchanged;

export function selectTests(
	request: WholeCategory,
	available: readonly string[],
): WholeSelection;
export function selectTests(
	request: TestRequest,
	available: readonly string[],
): ChangedSelection;
export function selectTests(
	request: TestRequest,
	available: readonly string[],
): ChangedSelection {
	const { category } = request;
	if (available.length === 0) return { kind: "empty", category };
	const [first, ...rest] =
		request.scope === "whole"
			? available
			: available.filter((file) => request.files.has(file));
	return first === undefined
		? { kind: "unchanged", category }
		: { kind: "tests", files: [first, ...rest] };
}

export function emptyCategoryMessage(
	category: TestCategory,
	manualOnly: number,
): string {
	return manualOnly > 0
		? `run-tests: --category=${category} selects no test: its ${manualOnly} test file(s) run only with --include-manual or --manual.`
		: `run-tests: --category=${category} selects no test. Point its patterns in scripts/lib/test-request.mts at the tests it names, or remove the category and the command that asks for it.`;
}
