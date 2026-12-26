import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unreadCliOptions } from "../checks/unread-cli-options.mts";

const COMMAND = "apps/cli/src/command.ts";
const SHELL_OPTIONS = "packages/internal/core/cli-shell/src/shell-options.ts";
const SUBCOMMANDS = "packages/internal/core/cli-shell/src/subcommands.ts";

function unread(sources: Readonly<Record<string, string>>): string[] {
	return unreadCliOptions(new Map(Object.entries(sources))).map(
		({ file, line, option }) => `${file}:${line} ${option}`,
	);
}

const PARSE_ARGS_TABLE = `parseArgs({ options: {
	"dry-run": { type: "boolean" },
	reason: {
		type: "string",
	},
} });
`;

describe("unreadCliOptions", () => {
	it("names every declared option no source reads", () => {
		assert.deepEqual(
			unread({
				[COMMAND]: PARSE_ARGS_TABLE,
				[SUBCOMMANDS]: `table({
	defaultSubcommand: "value",
	options: { "secondary-db": "value", setup: "switch" },
	common: ["secondary-db", "setup"],
});`,
				[SHELL_OPTIONS]: `"--to": { verbs: ["up"], key: "to", kind: "value" },`,
			}),
			[
				`${COMMAND}:2 dry-run`,
				`${COMMAND}:3 reason`,
				`${SUBCOMMANDS}:3 secondary-db`,
				`${SUBCOMMANDS}:3 setup`,
				`${SHELL_OPTIONS}:1 to`,
			],
		);
	});

	for (const [form, reader] of [
		["a property", `values["dry-run"]; values.reason;`],
		["a helper", `flag(values, "dry-run"); text(values, "reason");`],
		["destructuring", `const { "dry-run": dry, reason } = values;`],
	] as const)
		it(`accepts options read through ${form}`, () => {
			assert.deepEqual(unread({ [COMMAND]: PARSE_ARGS_TABLE + reader }), []);
		});

	it("ignores typed fields outside an option table", () => {
		assert.deepEqual(
			unread({ [COMMAND]: `const schema = { save: { type: "boolean" } };` }),
			[],
		);
	});
});
