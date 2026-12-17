import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

const read = (name: string) =>
	readFileSync(new URL(name, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { readFileSync } from "node:fs";
import {
	parseCommercialRequest,
	parseComparisonRequest,
} from "../dist/index.js";
import { certifyCommercial } from "./verify-commercial.mts";
import { certifyComparison } from "./verify-comparison.mts";

const [kind, ...paths] = process.argv.slice(2);
if (!paths.length || (kind !== "commercial" && kind !== "comparison"))
	throw new Error(
		"Usage: node model/verify-manifest.mts commercial|comparison request.json ...",
	);
for (const path of paths) {
	const input: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (kind === "commercial") {
		const { checks, report } = certifyCommercial(parseCommercialRequest(input));
		console.log(
			JSON.stringify({
				path,
				checks,
				status: report.status,
				visits: report.visits,
				reason: report.status === "rejected" ? report.reason : undefined,
			}),
		);
		if (report.status === "rejected") process.exitCode = $reject;
		if (report.status === "incomplete" && process.exitCode !== $guard)
			process.exitCode = $short;
	} else {
		const certificate = certifyComparison(parseComparisonRequest(input));
		if ("rejection" in certificate) {
			console.log(
				JSON.stringify({
					path,
					checks: certificate.checks,
					...certificate.rejection,
				}),
			);
			process.exitCode = $failure;
			continue;
		}
		const { checks, report } = certificate;
		const offers = report.map(({ id, status }) => ({ id, status }));
		console.log(JSON.stringify({ path, checks, offers }));
		if (process.exitCode !== $keep && offers.some((o) => o.status === "incomplete"))
			process.exitCode = $partial;
	}
}
`),
	parse(read("verify-manifest.mts")),
	holes,
);
const proof = read("CertificateBatch.smt2").replace(
	/@(\w+)/g,
	(_, id: string) => {
		const key = "$" + id;
		const node = holes.get(key);
		ok(node && ts.isNumericLiteral(node) && /^[12]$/.test(node.getText()), id);
		holes.delete(key);
		return node.getText();
	},
);
strictEqual(holes.size, 0);
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(proof), "unsat" + "\nsat".repeat(7));
for (const [from, to] of [
	["(ite rejected 1 before)", "(ite rejected 2 before)"],
	["(distinct first 1)", "true"],
	["2 first)", "1 first)"],
	["(ite rejected 1 (ite", "(ite rejected 2 (ite"],
	["(distinct before 1)", "true"],
	["2 before)))", "1 before)))"],
	["(> offerHits 0)", "(> offerHits 1)"],
	["(ite currentHit 1 0)", "0"],
	["2 before)))", "2 0)))"],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Certificate batch exit codes preserve rejection and incomplete search across arbitrary prefixes",
);
