#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	checkInputText,
	inputOrDefault,
	readEnvironment,
} from "../lib/input-schemas.mts";
import { parseLockfile, productionPackages } from "../lib/pnpm-lockfile.mts";
import {
	asList,
	asObject,
	asText,
	type JsonObject,
	type JsonValue,
	parseJson,
} from "./ci-health.mts";

export const EXCEPTIONS_CUE = join(
	import.meta.dirname,
	"data-models",
	"dependency_advisories.cue",
);
export const LOCKFILE = "pnpm-lock.yaml";
const ADVISORY_URL =
	"https://registry.npmjs.org/-/npm/v1/security/advisories/bulk";
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_DELAYS_MS = [1_000, 4_000, 10_000];

export type PackageVersions = ReadonlyMap<string, ReadonlySet<string>>;

export type Finding = Readonly<{
	advisory: string;
	package: string;
	version: string;
	severity: string;
	title: string;
	affected: string;
}>;

export type Exception = Readonly<{
	advisory: string;
	package: string;
	reason: string;
	expires: string;
}>;

export type AdvisoryIo = Readonly<{
	fetch: typeof fetch;
	wait: (ms: number) => Promise<void>;
}>;

const defaultIo: AdvisoryIo = {
	fetch,
	wait: (ms) => delay(ms),
};

export async function readRegistry(
	url: string,
	init: RequestInit,
	io: AdvisoryIo,
): Promise<JsonObject | undefined> {
	let failure = "";
	for (const wait of [0, ...RETRY_DELAYS_MS]) {
		if (wait > 0) await io.wait(wait);
		try {
			const response = await io.fetch(url, {
				...init,
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			if (response.status === 404) return undefined;
			if (response.ok) {
				const document = asObject(parseJson(await response.text()));
				if (document) return document;
				failure = "the registry did not answer with a JSON object";
			} else failure = `the registry answered ${response.status}`;
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
	}
	throw new Error(failure);
}

async function readAdvisories(
	packages: Readonly<Record<string, readonly string[]>>,
	io: AdvisoryIo,
): Promise<JsonValue> {
	let failure = "the registry answered 404";
	try {
		const answer = await readRegistry(
			ADVISORY_URL,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(packages),
			},
			io,
		);
		if (answer) return answer;
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	}
	throw new Error(`could not read npm advisories: ${failure}`);
}

export async function findAdvisories(
	packages: PackageVersions,
	io: AdvisoryIo = defaultIo,
): Promise<Finding[]> {
	const rounds: Map<string, string>[] = [];
	for (const [name, versions] of packages)
		for (const [index, version] of [...versions].sort().entries()) {
			const round = rounds[index] ?? new Map<string, string>();
			round.set(name, version);
			rounds[index] = round;
		}
	const findings: Finding[] = [];
	for (const round of rounds) {
		const answer = asObject(
			await readAdvisories(
				Object.fromEntries([...round].map(([name, value]) => [name, [value]])),
				io,
			),
		);
		for (const [name, entries] of Object.entries(answer ?? {})) {
			const version = round.get(name);
			if (version === undefined) continue;
			for (const entry of asList(entries)) {
				const advisory = asObject(entry);
				const id = /GHSA(?:-[0-9a-z]{4}){3}$/u.exec(
					asText(advisory?.url) ?? "",
				)?.[0];
				if (!id)
					throw new Error(`npm sent an advisory for ${name} with no GHSA id`);
				findings.push({
					advisory: id,
					package: name,
					version,
					severity: asText(advisory?.severity) ?? "unknown",
					title: asText(advisory?.title) ?? "",
					affected: asText(advisory?.vulnerable_versions) ?? "",
				});
			}
		}
	}
	const order = (finding: Finding) =>
		`${finding.package}\0${finding.version}\0${finding.advisory}`;
	return findings.sort((a, b) =>
		order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0,
	);
}

export function changedPackages(
	base: PackageVersions,
	head: PackageVersions,
): Map<string, Set<string>> {
	const changed = new Map<string, Set<string>>();
	for (const [name, versions] of head) {
		const before = base.get(name) ?? new Set<string>();
		if ([...versions].every((version) => before.has(version))) continue;
		changed.set(name, new Set([...before, ...versions]));
	}
	return changed;
}

export function addedFindings(
	base: PackageVersions,
	findings: readonly Finding[],
): Finding[] {
	const inBase = (finding: Finding) =>
		base.get(finding.package)?.has(finding.version) ?? false;
	const known = new Set(
		findings
			.filter(inBase)
			.map((finding) => `${finding.package}\0${finding.advisory}`),
	);
	return findings.filter(
		(finding) =>
			!inBase(finding) && !known.has(`${finding.package}\0${finding.advisory}`),
	);
}

export function isExcepted(
	finding: Finding,
	exceptions: readonly Exception[],
	today: string,
): boolean {
	return exceptions.some(
		(exception) =>
			exception.advisory === finding.advisory &&
			exception.package === finding.package &&
			exception.expires >= today,
	);
}

export function readCueExceptions<Entry>(
	cueBinary: string,
	cueFile: string,
): Entry[] {
	const text = execFileSync(
		cueBinary,
		["export", resolve(cueFile), "-e", "exceptions", "--out", "json"],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return JSON.parse(text) as Entry[];
}

export function readExceptions(
	cueBinary: string,
	cueFile: string = EXCEPTIONS_CUE,
): Exception[] {
	return readCueExceptions<Exception>(cueBinary, cueFile);
}

export function cueBinary(env: NodeJS.ProcessEnv): string {
	return inputOrDefault(
		"HOBO_CUE_BIN",
		readEnvironment(env, "HOBO_CUE_BIN", checkInputText),
		"cue",
	);
}

export function describeFinding(finding: Finding): string {
	return `${finding.package}@${finding.version}: ${finding.severity} ${finding.advisory} ${finding.title} (affects ${finding.affected})`;
}

export type CheckInputs = Readonly<{
	base: string;
	head: string;
	exceptions: readonly Exception[];
	today: string;
	log: (line: string) => void;
}>;

export async function checkAdded(
	inputs: CheckInputs,
	io: AdvisoryIo = defaultIo,
): Promise<number> {
	const base = productionPackages(parseLockfile(inputs.base));
	const head = productionPackages(parseLockfile(inputs.head));
	const changed = changedPackages(base, head);
	if (changed.size === 0) {
		inputs.log("no production package version was added");
		return 0;
	}
	const added = addedFindings(base, await findAdvisories(changed, io));
	const refused = added.filter(
		(finding) => !isExcepted(finding, inputs.exceptions, inputs.today),
	);
	inputs.log(
		`${changed.size} production package(s) gained a version; ${added.length} new advisory match(es), ${added.length - refused.length} excepted`,
	);
	if (refused.length === 0) return 0;
	inputs.log("This change adds production packages with known advisories:");
	for (const finding of refused) inputs.log(`- ${describeFinding(finding)}`);
	inputs.log(
		"Move to a fixed version. If none exists, record the reachability and an expiry date in scripts/ci/data-models/dependency_advisories.cue.",
	);
	return 1;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const base = process.argv
		.find((arg) => arg.startsWith("--base="))
		?.slice("--base=".length);
	if (!base)
		throw new Error("usage: dependency-advisories.mts --base=<commit>");
	process.exitCode = await checkAdded({
		base: execFileSync(
			"git",
			["show", "--end-of-options", `${base}:${LOCKFILE}`],
			{
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			},
		),
		head: readFileSync(LOCKFILE, "utf8"),
		exceptions: readExceptions(cueBinary(process.env)),
		today: new Date().toISOString().slice(0, 10),
		log: (line) => console.log(line),
	});
}
