import { BINDLE_PRIMITIVES, BINDLE_RUNTIMES } from "@hobo/manifest-profiles";

import { CANDIDATE_BUCKETS, type CandidateBucket } from "./candidate.js";
import { cellKey } from "./grid.js";
import type {
	CapabilityMatrix,
	CapabilityMatrixCell,
	MatrixExclusionCode,
} from "./matrix.js";

const BUCKET_MARKERS: readonly (readonly [CandidateBucket, string])[] = [
	["native", "n"],
	["pack", "p"],
	["bridge", "b"],
	["substrate", "h"],
	["sponsor", "s"],
];

const LEGEND = [
	"Legend: `n` provider-native · `p` HoBo pack on generic compute · `b` bridge ·",
	"`h` HoBo-operated substrate · `s` sponsor-backed fallback. Counts are of",
	"definitions selectable at the evaluation instant; definitions held back by",
	"evidence or conformance state are listed under Held back, never added in.",
].join("\n");

const EXCLUSION_ACTION = {
	"no-declared-semantics": "Declare the definition’s semantics.",
	"unregistered-profile": "Register the profile or reference an existing one.",
	"no-runtime-model": "Declare a runtime model for this definition.",
	"unknown-runtime-model": "Choose a supported Bindle runtime model.",
	"unknown-realization": "Specify a native, pack or bridge implementation.",
} satisfies Record<MatrixExclusionCode, string>;

function codeSpan(value: string): string {
	const text = value.replace(
		/[\p{C}\p{Zl}\p{Zp}`|<>[\]\\]/gu,
		(character) => `\\u{${character.codePointAt(0)?.toString(16)}}`,
	);
	return `\`${text}\``;
}

function identifier(value: string): string {
	return /^[a-z0-9]+(?:[./-][a-z0-9]+)*$/iu.test(value) &&
		!/\bwww\./iu.test(value)
		? value
		: codeSpan(value);
}

function availableSummary(cell: CapabilityMatrixCell): string {
	return BUCKET_MARKERS.map(
		([bucket, marker]) => `${marker}${cell.buckets[bucket].available.length}`,
	).join(" ");
}

function tableRow(cells: readonly string[]): string {
	return `| ${cells.join(" | ")} |`;
}

function cellsByKey(
	matrix: CapabilityMatrix,
): ReadonlyMap<string, CapabilityMatrixCell> {
	return new Map(matrix.cells.map((cell) => [cell.key, cell]));
}

export function renderCapabilityMatrixMarkdown(
	matrix: CapabilityMatrix,
): string {
	const byKey = cellsByKey(matrix);
	const lines: string[] = [
		"# HoBo capability matrix",
		"",
		"Derived from registered Resource Definitions and their trust evidence.",
		"This file is generated; edit the catalog, not the table.",
		"",
		`- Evaluation instant: \`${matrix.evaluatedAtMs}\``,
		`- Matrix digest: ${codeSpan(matrix.digest)}`,
		`- Profile registry digest: ${codeSpan(matrix.profileRegistryDigest)}`,
		`- Trust bundle digest: ${codeSpan(matrix.trustBundleDigest)}`,
		"",
		"## Coverage",
		"",
		tableRow(["primitive \\ runtime", ...BINDLE_RUNTIMES]),
		tableRow(["---", ...BINDLE_RUNTIMES.map(() => "---")]),
	];

	for (const primitive of BINDLE_PRIMITIVES) {
		const columns = BINDLE_RUNTIMES.map((runtime) => {
			const cell = byKey.get(cellKey(primitive, runtime));
			if (cell === undefined) return "—";
			return `${cell.verdict}<br>${availableSummary(cell)}`;
		});
		lines.push(tableRow([primitive, ...columns]));
	}

	lines.push("", LEGEND, "", "## Registered candidates", "");

	const occupied = matrix.cells.filter((cell) => cell.candidates.length > 0);
	if (occupied.length === 0) {
		lines.push(
			"No definition is registered for any cell. The matrix is empty because",
			"the catalog is, not because coverage was omitted.",
		);
	} else {
		for (const cell of occupied) {
			lines.push(`### ${cell.key}`, "", `- verdict: ${cell.verdict}`);
			for (const bucket of CANDIDATE_BUCKETS) {
				const occupancy = cell.buckets[bucket];
				if (occupancy.available.length === 0) continue;
				lines.push(
					`- ${bucket}: ${occupancy.available.map(identifier).join(", ")}`,
				);
			}
			const heldBack = CANDIDATE_BUCKETS.flatMap((bucket) =>
				cell.buckets[bucket].unavailable.map(
					(id) => `${identifier(id)} (${bucket})`,
				),
			);
			if (heldBack.length > 0) {
				lines.push(`- held back: ${heldBack.join(", ")}`);
			}
			lines.push("");
		}
	}

	if (matrix.excluded.length > 0) {
		lines.push("## Excluded claims", "");
		for (const exclusion of matrix.excluded) {
			const subject = [exclusion.definitionId, exclusion.profileId]
				.filter(Boolean)
				.map(identifier)
				.join(" → ");
			lines.push(
				`- ${subject}: ${exclusion.code} — ${EXCLUSION_ACTION[exclusion.code]}`,
			);
		}
		lines.push("");
	}

	return `${lines.join("\n").replace(/\n+$/u, "")}\n`;
}
