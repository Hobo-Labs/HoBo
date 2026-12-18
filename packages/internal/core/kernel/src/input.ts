import {
	checkInputText,
	checkNonNegativeInteger,
	checkPortNumber,
	checkPositiveInteger,
	type ParsedInputText,
	type ParsedNonNegativeInteger,
	type ParsedPortNumber,
	type ParsedPositiveInteger,
} from "./_generated/cue/data_models/parse.js";
import type { CueCheck, CueViolation, Parsed } from "./cue.js";

export {
	checkInputText,
	checkNonNegativeInteger,
	checkPortNumber,
	checkPositiveInteger,
	type ParsedInputText,
	type ParsedNonNegativeInteger,
	type ParsedPortNumber,
	type ParsedPositiveInteger,
};

export type InputCheck<Definition extends string, T> = (
	value: string | number,
) => CueCheck<Definition, T>;

export type InputReading<Definition extends string, T> =
	| Readonly<{ kind: "missing" }>
	| Readonly<{
			kind: "invalid";
			text: string;
			violations: readonly CueViolation[];
	  }>
	| Readonly<{ kind: "present"; value: Parsed<Definition, T> }>;

export type InputEncoding = "text" | "number";

export class InvalidInputError extends TypeError {
	readonly input: string;
	readonly text: string;
	readonly violations: readonly CueViolation[];

	constructor(
		input: string,
		text: string,
		violations: readonly CueViolation[],
	) {
		super(
			`${input} is invalid: ${violations
				.map((violation) => `${violation.path || "/"} ${violation.message}`)
				.join("; ")}`,
		);
		this.name = "InvalidInputError";
		this.input = input;
		this.text = text;
		this.violations = violations;
	}
}

const DECIMAL_TEXT = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u;

function decode(text: string, encoding: InputEncoding): string | number {
	return encoding === "number" && DECIMAL_TEXT.test(text) ? Number(text) : text;
}

export function readInput<Definition extends string, T>(
	text: string | undefined,
	check: InputCheck<Definition, T>,
	encoding: InputEncoding = "text",
): InputReading<Definition, T> {
	if (text === undefined) return { kind: "missing" };
	const checked = check(decode(text, encoding));
	return checked.ok
		? { kind: "present", value: checked.value }
		: { kind: "invalid", text, violations: checked.violations };
}

export function readEnvironment<Definition extends string, T>(
	environment: Readonly<Record<string, string | undefined>>,
	name: string,
	check: InputCheck<Definition, T>,
	encoding: InputEncoding = "text",
): InputReading<Definition, T> {
	const text = environment[name];
	return readInput(text === "" ? undefined : text, check, encoding);
}

export function inputOrDefault<Definition extends string, T, Fallback>(
	input: string,
	reading: InputReading<Definition, T>,
	fallback: Fallback,
): Parsed<Definition, T> | Fallback {
	switch (reading.kind) {
		case "missing":
			return fallback;
		case "present":
			return reading.value;
		case "invalid":
			throw new InvalidInputError(input, reading.text, reading.violations);
	}
}

export function requireInput<Definition extends string, T>(
	input: string,
	reading: InputReading<Definition, T>,
): Parsed<Definition, T> {
	if (reading.kind === "present") return reading.value;
	if (reading.kind === "invalid")
		throw new InvalidInputError(input, reading.text, reading.violations);
	throw new InvalidInputError(input, "", [
		{ path: "", keyword: "required", message: "is required" },
	]);
}
