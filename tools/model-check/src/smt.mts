import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const engines = {
	yices: {
		file: "yices-smt2-2.8.0",
		digest: "70f6d5fa389678f893cc107de1559a4fc08f9e228934e4104f3eb314c237f143",
		args: ["--incremental"],
	},
	cvc5: {
		file: "cvc5-1.5.0",
		digest: "f8ddc08a292b0d21ff0ec68371c742c14abe09df3a118ba913ec7e47459b602c",
		args: ["--incremental", "--lang=smt2"],
	},
};
type Engine = keyof typeof engines;
type Measurement = { engine: Engine; verdicts: string };
const checked: Partial<Record<Engine, string>> = {};
let measured: Map<string, Measurement> | undefined;

function measurements() {
	const rows = readFileSync(
		new URL("./measured-smt.tsv", import.meta.url),
		"utf8",
	);
	const table = new Map<string, Measurement>();
	for (const row of rows.trimEnd().split(/\r?\n/u)) {
		const [key, engine, verdicts, extra] = row.split("\t");
		if (
			!key ||
			!/^[0-9a-f]{64}$/u.test(key) ||
			table.has(key) ||
			(engine !== "yices" && engine !== "cvc5") ||
			!verdicts ||
			!/^[su]+$/u.test(verdicts) ||
			extra !== undefined
		)
			throw new Error("Invalid SMT measurement");
		table.set(key, { engine, verdicts });
	}
	return table;
}

function executable(engine: Engine) {
	const tool = engines[engine];
	const file = join(
		process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
		"hobo",
		"verification",
		tool.file,
	);
	const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
	if (!stat) return;
	const version = [file, stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":");
	if (checked[engine] !== version) {
		if (
			createHash("sha256").update(readFileSync(file)).digest("hex") !==
			tool.digest
		)
			throw new Error(`Unexpected ${tool.file} binary`);
		checked[engine] = version;
	}
	return file;
}

export function checkedSmtOutput(
	result: string,
	engine: Engine | "z3",
	verdicts: string,
): string {
	const answers = result.trim().split(/\s+/u);
	if (
		answers.length !== verdicts.length ||
		answers.some(
			(answer, index) => answer !== (verdicts[index] === "s" ? "sat" : "unsat"),
		)
	)
		throw new Error(`Unexpected ${engine} SMT verdicts`);
	return result;
}

export function solveSmt(
	seconds: number | undefined,
	options: {
		input: string;
		encoding: "utf8";
		maxBuffer?: number;
		timeout?: number;
	},
): string {
	const { input } = options;
	let match: Measurement | undefined;
	if (process.platform === "linux" && process.arch === "x64") {
		measured ??= measurements();
		match = measured.get(createHash("sha256").update(input).digest("hex"));
		if (match) {
			const { engine, verdicts } = match;
			const file = executable(engine);
			if (file) {
				const script =
					engine === "yices"
						? input
								.replaceAll("(push)", "(push 1)")
								.replaceAll("(pop)", "(pop 1)")
						: input;
				const config = { ...options, input: script };
				if (seconds !== undefined)
					config.timeout = Math.min(
						options.timeout ?? Infinity,
						seconds * 1000,
					);
				const result = execFileSync(file, engines[engine].args, config);
				return checkedSmtOutput(result, engine, verdicts);
			}
		}
	}
	const result = execFileSync(
		process.env.HOBO_Z3 ?? "z3",
		seconds === undefined ? ["-in"] : ["-in", `-T:${seconds}`],
		options,
	);
	return match ? checkedSmtOutput(result, "z3", match.verdicts) : result;
}
