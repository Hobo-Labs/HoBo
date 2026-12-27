import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { compareCatalogDecimals } from "../src/planner/price-quality.js";

const law = "Catalog decimals compare by exact value or not at all";
const LONGEST_FRACTION = 126;
const LONGEST_TEXT = LONGEST_FRACTION + 2;

type Operand = {
	integer: string;
	fraction: string;
	malformed: string | null;
};
type Scenario = { left: Operand; right: Operand };

const decimal = (integer: string, fraction = ""): Operand => ({
	integer,
	fraction,
	malformed: null,
});
const malformed = (text: string): Operand => ({
	integer: "0",
	fraction: "",
	malformed: text,
});
const LONGEST = "1".repeat(LONGEST_FRACTION);
const TOO_LONG = `0.${LONGEST}1`;

const operand = fc.record({
	integer: fc.constantFrom(
		"0",
		"1",
		"2",
		"9",
		"10",
		"9007199254740992",
		"9007199254740993",
	),
	fraction: fc.constantFrom(
		"",
		"0",
		"1",
		"09",
		"10",
		"5",
		"000",
		"00000000000000001",
		LONGEST,
	),
	malformed: fc.constantFrom(
		null,
		null,
		null,
		"",
		"01",
		"-1",
		"1.",
		".5",
		"1e3",
		"3 USD",
		TOO_LONG,
	),
});

const text = ({ integer, fraction, malformed: raw }: Operand) =>
	raw ?? (fraction ? `${integer}.${fraction}` : integer);

const ordered = (value: Operand) =>
	value.malformed === null && text(value).length <= LONGEST_TEXT;

const scaled = ({ integer, fraction }: Operand) =>
	BigInt(integer) * 10n ** BigInt(LONGEST_FRACTION) +
	BigInt(fraction.padEnd(LONGEST_FRACTION, "0"));

oracleProperty({
	id: "catalog-decimal-order",
	owns: ["src/planner/price-quality.ts#compareCatalogDecimals"],
	law: {
		statement:
			"Two plain decimals of at most 128 characters compare by their exact value, whatever their trailing zeros. A longer or malformed operand has no order.",
		authority:
			"ADR-0167, catalog price quality and cost-optimal claims; @hobo/economics-pricing plain decimal monetary grammar.",
		limits: "Placement cost selectors read the sign; units are not compared.",
	},
	histories: {
		arbitrary: fc.record({ left: operand, right: operand }),
		fixedSeeds: [3901],
		runs: 100,
		bases: 1,
		constructed: (
			[
				["longer integer", decimal("10"), decimal("9")],
				["shorter integer", decimal("9"), decimal("10")],
				[
					"larger integer",
					decimal("9007199254740993"),
					decimal("9007199254740992"),
				],
				["smaller integer", decimal("1"), decimal("2")],
				["trailing zeros", decimal("1"), decimal("1", "000")],
				["finer fraction", decimal("1", "00000000000000001"), decimal("1")],
				["smaller fraction", decimal("0", "09"), decimal("0", "1")],
				["longest left", decimal("0", LONGEST), decimal("0", "1")],
				["longest right", decimal("0", "1"), decimal("0", LONGEST)],
				["overlong left", malformed(TOO_LONG), decimal("1")],
				["overlong right", decimal("1"), malformed(TOO_LONG)],
				["malformed left", malformed("01"), decimal("1")],
				["malformed right", decimal("1"), malformed("1e3")],
			] satisfies [string, Operand, Operand][]
		).map(([name, left, right]) => ({
			name,
			enters: [],
			build: () => ({ left, right }),
		})),
	},
	label: (h: Scenario) => `${text(h.left)} against ${text(h.right)}`,
	model({ left, right }) {
		if (![left, right].every(ordered)) return { order: null };
		const difference = scaled(left) - scaled(right);
		return { order: difference === 0n ? 0 : difference < 0n ? -1 : 1 };
	},
	driver({ left, right }, observe) {
		try {
			const order = compareCatalogDecimals(text(left), text(right));
			observe("order", { order: order ?? null });
		} catch (error) {
			observe("order", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	},
	check: (_h, trace, expected) =>
		differs("order", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "order a malformed operand",
			law,
			history: { constructed: "malformed left" },
			corrupt: (trace) => trace.map((row) => ({ ...row, value: { order: 0 } })),
		},
	],
});
