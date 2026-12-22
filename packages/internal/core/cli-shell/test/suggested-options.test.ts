import { describe, expect, it } from "vitest";
import {
	CANONICAL_VERBS,
	helpText,
	undeclaredOptions,
	verbHelpText,
} from "../src/index.js";

describe("suggested options", () => {
	it("suggests in help only options the parser accepts", () => {
		expect(undeclaredOptions(helpText())).toEqual([]);
		for (const { name } of CANONICAL_VERBS)
			expect(undeclaredOptions(verbHelpText(name)), name).toEqual([]);
	});

	it.each([
		["hobo up ./platform --seed", "hobo up", "--seed"],
		["Run `hobo login --unlock` first.", "hobo login", "--unlock"],
		[
			"hobo access break-glass|request <class> [--approver <id>]",
			"hobo access request",
			"--approver",
		],
		[
			"hobo deploy window define --file <f> | list | override <w> --file <f>",
			"hobo deploy window override",
			"--file",
		],
		[
			"hobo up [global flags]\n          [--what-if] [--hold]",
			"hobo up",
			"--hold",
		],
		[
			"hobo deploy agent enroll --token bootstrap-token",
			"hobo deploy agent enroll",
			"--token",
		],
		["`hobo erase <subject>` (or `--subject <id>`)", "hobo erase", "--subject"],
	])("names the refused option in %j", (text, command, option) => {
		expect(undeclaredOptions(text)).toEqual([{ command, option }]);
	});

	it.each([
		"hobo claim needs an account: `hobo claim <account>` (or `--to <account>`).",
		"hobo dev -- --not-an-option",
		"hobo deploy camp manage <camp> --management managed|observe-only",
		"Run gh pr create --fill, then hobo up --what-if.",
	])("accepts %j", (text) => {
		expect(undeclaredOptions(text)).toEqual([]);
	});

	it("asks the verb's own parser where the shell hands tokens over", () => {
		const text = "hobo ci status --relay <origin> --bogus";
		expect(undeclaredOptions(text)).toEqual([]);
		expect(
			undeclaredOptions(text, { ci: (_, option) => option === "--relay" }),
		).toEqual([{ command: "hobo ci status", option: "--bogus" }]);
	});
});
