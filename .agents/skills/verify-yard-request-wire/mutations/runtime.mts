import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	occurrences,
	replaceEvery,
	say,
	tail,
	vitestFailed,
	vitestIn,
	vitestPassed,
	withScratchPackage,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_WIRE_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));
const config = fileURLToPath(
	new URL("../models/vitest.config.mts", import.meta.url),
);
const test = "test/yard-request-wire.test.ts";
const parserCases = new Set([
	"residency",
	"camp-exact-decoder",
	"yard-exact-decoder",
	"yard-blank-decoder",
]);
const schemaCases = new Set([
	"camp-exact-cue",
	"camp-blank-cue",
	"yard-exact-cue",
	"yard-blank-cue",
]);

const LINE = new RegExp(
	String.raw`[^\n\r\v\f\x1c-\x1e\x85  ]*(?:\r\n|[\n\r\v\f\x1c-\x1e\x85  ]|$)`,
	"g",
);

function onlyLine(text: string, prefix: string, label: string): string {
	const lines = (text.match(LINE) ?? []).filter(
		(line) => line !== "" && line.startsWith(prefix),
	);
	if (lines.length !== 1) throw new Error(`expected one ${label}`);
	return lines[0] ?? "";
}

function mustOnce(text: string, before: string, message: string): void {
	if (occurrences(text, before) !== 1) throw new Error(message);
}

await withScratchPackage(
	"hobo-wire-mutants-",
	path.join(repo, "packages/economics/broker"),
	"broker",
	async (scratch) => {
		const source = path.join(scratch, "src/yard-placement/wire.ts");
		const original = readFileSync(source, "utf8");
		const parser = path.join(scratch, "src/yard-placement/deploy.ts");
		const parserOriginal = readFileSync(parser, "utf8");
		const schema = path.join(scratch, "data-models/yard_placement.cue");
		const schemaOriginal = readFileSync(schema, "utf8");
		const nonblank = onlyLine(
			schemaOriginal,
			"#CampNonblank:",
			"Camp nonblank constraint",
		);
		const yardNonblank = onlyLine(
			schemaOriginal,
			"#YardIdNonblank:",
			"Yard ID nonblank constraint",
		);
		const cases: readonly (readonly [string, string, string, string])[] =
			[
			["unknown", "if (!Buffer.from(withUnknown).equals(Buffer.from(withoutUnknown)))", "if (false && !Buffer.from(withUnknown).equals(Buffer.from(withoutUnknown)))", "refuses unknown root"],
			["amount", "message.spendEstimateUsd < 0", "false", "refuses a negative estimate even"],
			["tenant", "!message.ownerTenantId || !message.objective || !message.yard.requestId", "!message.objective || !message.yard.requestId", "refuses an empty tenant"],
			["duplicate-labels", "if (seen.has(entry.key)) throw new TypeError(\"duplicate placement label\");", "", "rejects incomplete or ambiguous value encodings"],
			["property-text", "!isJsonObject(properties) ||\n\t\tJSON.stringify(properties) !== yardLayout.propertiesJson", "!isJsonObject(properties)", "rejects incomplete or ambiguous value encodings"],
			["residency", "\t\t\t\tparseYardResidencyTag(entry);", "\t\t\t\t/* omit preflight */", "refuses invalid residency even when the digest matches"],
			["camp-exact-decoder", "if (raw.camp.selectionMode === \"exact\" && raw.camp.campId === undefined)", "if (false && raw.camp.selectionMode === \"exact\" && raw.camp.campId === undefined)", "refuses an exact Camp without an ID even when"],
			["camp-exact-cue", "\tif selection_mode == \"exact\" {\n\t\tcamp_id!: #CampNonblank\n\t}\n", "", "Yard request CUE contract.*refuses an exact Camp without an ID"],
			["camp-blank-cue", nonblank, "#CampNonblank: string\n", "agrees with Camp parser nonblank"],
			["yard-exact-decoder", "yardRaw.selectionMode === \"exact\" &&\n\t\tyardRaw.requestedYardId === undefined", "false && yardRaw.requestedYardId === undefined", "refuses an exact Yard without an ID even when"],
			["yard-blank-decoder", "!yardRaw.requestedYardId.trim()", "false", "agrees with the parser on Yard ID presence"],
			["yard-exact-cue", "\tif selection_mode == \"exact\" {\n\t\trequested_yard_id!: #YardIdNonblank\n\t}\n", "", "Yard request CUE contract.*refuses an exact Yard without an ID"],
			["yard-blank-cue", yardNonblank, "#YardIdNonblank: string\n", "agrees with the parser on Yard ID presence"],
			["canonical", "digest !== contentHashOf(raw) || digest !== message.requestDigest", "digest !== message.requestDigest", "refuses noncanonical wire fields"],
			["digest", "digest !== contentHashOf(raw) || digest !== message.requestDigest", "digest !== contentHashOf(raw)", "refuses old, incomplete"]
		];
		const run = (pattern: string) =>
			vitestIn(
				repo,
				[
					test,
					"--root",
					scratch,
					"--config",
					config,
					"--maxWorkers=1",
					"--no-file-parallelism",
					"-t",
					pattern,
				],
				180_000,
			);
		for (const [name, before, after, pattern] of cases) {
			const [target, targetOriginal] = parserCases.has(name)
				? [parser, parserOriginal]
				: schemaCases.has(name)
					? [schema, schemaOriginal]
					: [source, original];
			mustOnce(
				targetOriginal,
				before,
				`${name}: expected exactly one source match`,
			);
			const control = await run(pattern);
			if (!vitestPassed(control))
				throw new Error(
					`${name} control failed: ${tail(control.output, 5000)}`,
				);
			say(`Control passed: ${name}`);
			writeFileSync(target, replaceEvery(targetOriginal, before, after));
			if (name === "amount") {
				const redundant = await run(pattern);
				if (!vitestPassed(redundant))
					throw new Error(
						`parser amount guard failed: ${tail(redundant.output, 5000)}`,
					);
				say("Parser guard independently rejects negative amounts");
				mustOnce(
					parserOriginal,
					"raw.spendEstimateUsd < 0",
					"expected exactly one parser amount guard",
				);
				writeFileSync(
					parser,
					replaceEvery(parserOriginal, "raw.spendEstimateUsd < 0", "false"),
				);
			}
			const result = await run(pattern);
			if (!vitestFailed(result, test))
				throw new Error(
					`${name} expected assertion failure missing: ${tail(result.output, 5000)}`,
				);
			say(`Expected real-code failure: ${name}`);
			writeFileSync(source, original);
			writeFileSync(parser, parserOriginal);
			writeFileSync(schema, schemaOriginal);
		}
	},
);
