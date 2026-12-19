import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	type InputCheck,
	type InputEncoding,
	InvalidInputError,
	inputOrDefault,
	readEnvironment,
	readInput,
} from "../src/input.js";
import {
	checkInputText,
	checkNonNegativeInteger,
	checkPortNumber,
	checkPositiveInteger,
} from "../src/input-schemas.js";

const SEED = 20261218;
const RUNS = 400;
const DEFAULT = Symbol("default");

type Schema = Readonly<{
	name: string;
	check: InputCheck<string, string | number>;
	encoding: InputEncoding;
}>;

const SCHEMAS: readonly Schema[] = [
	{ name: "InputText", check: checkInputText, encoding: "text" },
	{ name: "PortNumber", check: checkPortNumber, encoding: "number" },
	{ name: "PositiveInteger", check: checkPositiveInteger, encoding: "number" },
	{
		name: "NonNegativeInteger",
		check: checkNonNegativeInteger,
		encoding: "number",
	},
];

const inputText = fc.oneof(
	fc.string({ unit: "grapheme-ascii" }),
	fc.string({ unit: "binary" }),
	fc.integer({ min: -100_000, max: 100_000 }).map(String),
	fc.double().map(String),
	fc.constantFrom(
		"",
		" ",
		" 80",
		"80 ",
		"0x50",
		"1e3",
		"8e1",
		"08",
		"-0",
		"NaN",
	),
);

function outcome(schema: Schema, text: string | undefined) {
	try {
		return {
			value: inputOrDefault(
				schema.name,
				readInput(text, schema.check, schema.encoding),
				DEFAULT,
			),
		};
	} catch (error) {
		return { error };
	}
}

describe("readInput with inputOrDefault", () => {
	it.each(SCHEMAS)("never gives an invalid $name the default", (schema) => {
		fc.assert(
			fc.property(inputText, (text) => {
				const reading = readInput(text, schema.check, schema.encoding);
				const result = outcome(schema, text);
				if (reading.kind === "invalid") {
					expect(result.error).toBeInstanceOf(InvalidInputError);
					expect("value" in result).toBe(false);
				} else {
					expect(reading.kind).toBe("present");
					expect(result.value).not.toBe(DEFAULT);
				}
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it.each(SCHEMAS)("gives only a missing $name the default", (schema) => {
		expect(outcome(schema, undefined)).toEqual({ value: DEFAULT });
	});

	it("refuses a port that is not a whole number from 0 to 65535", () => {
		for (const text of [
			"abc",
			"1.5",
			"65536",
			"80x",
			"",
			" 80",
			"-1",
			"8e1",
			"080",
		])
			expect(readInput(text, checkPortNumber, "number").kind).toBe("invalid");
		expect(readInput("8080", checkPortNumber, "number")).toEqual({
			kind: "present",
			value: 8080,
		});
	});

	it("reads an empty environment variable as missing and a blank one as invalid", () => {
		const environment = { EMPTY: "", BLANK: " ", SET: "vault" };
		expect(readEnvironment(environment, "EMPTY", checkInputText).kind).toBe(
			"missing",
		);
		expect(readEnvironment(environment, "UNSET", checkInputText).kind).toBe(
			"missing",
		);
		expect(readEnvironment(environment, "BLANK", checkInputText).kind).toBe(
			"invalid",
		);
		expect(readEnvironment(environment, "SET", checkInputText)).toEqual({
			kind: "present",
			value: "vault",
		});
	});
});
