#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type Lockfile, parseLockfile } from "../lib/pnpm-lockfile.mts";
import { asObject, asText, type JsonObject } from "./ci-health.mts";
import {
	type AdvisoryIo,
	cueBinary,
	LOCKFILE,
	readCueExceptions,
	readRegistry,
} from "./dependency-advisories.mts";

const EXCEPTIONS_CUE = join(
	import.meta.dirname,
	"data-models",
	"release_age.cue",
);
const REGISTRY = "https://registry.npmjs.org";
const DAY_MS = 86_400_000;
const MINIMUM_AGE_DAYS = 7;
const MINIMUM_AGE_MS = MINIMUM_AGE_DAYS * DAY_MS;
const CONCURRENT_READS = 16;

export type AgeException = Readonly<{
	package: string;
	version: string;
	advisory: string;
	reason: string;
}>;

type Reading =
	| Readonly<{ kind: "published"; at: number }>
	| Readonly<{ kind: "missing"; why: string }>
	| Readonly<{ kind: "unknown"; why: string }>;

const defaultIo: AdvisoryIo = { fetch, wait: (ms) => delay(ms) };

function exceptionKey(exception: AgeException): string {
	return `${exception.package}@${exception.version}`;
}

function resolution(block: string | undefined): string | undefined {
	return /^ {4}resolution: (.+)$/mu.exec(block ?? "")?.[1];
}

export function addedPackages(base: Lockfile, head: Lockfile): string[] {
	if (head.packages.size === 0)
		throw new Error("the lockfile lists no packages");
	return [...head.packages]
		.filter(
			([key, block]) =>
				!base.packages.has(key) ||
				resolution(base.packages.get(key)) !== resolution(block),
		)
		.map(([key]) => key)
		.sort();
}

function comesFromRegistry(block: string | undefined): boolean {
	return /^\{integrity: [^,{}]+\}$/u.test(resolution(block) ?? "");
}

function publishedAt(
	document: JsonObject | undefined,
	version: string,
): Reading {
	if (!document) return { kind: "missing", why: "npm has no such package" };
	const at = Date.parse(asText(asObject(document.time)?.[version]) ?? "");
	return Number.isNaN(at)
		? { kind: "missing", why: "npm gives no publish time for it" }
		: { kind: "published", at };
}

async function readPublishTimes(
	keys: readonly string[],
	io: AdvisoryIo,
): Promise<Map<string, Reading>> {
	const versions = new Map<string, string[]>();
	for (const key of keys) {
		const at = key.lastIndexOf("@");
		const name = key.slice(0, at);
		versions.set(name, [...(versions.get(name) ?? []), key.slice(at + 1)]);
	}
	const readings = new Map<string, Reading>();
	const queue = [...versions];
	let failure: string | undefined;
	const work = async () => {
		for (let next = queue.pop(); next; next = queue.pop()) {
			const [name, wanted] = next;
			let document: JsonObject | undefined;
			let unread = failure;
			if (unread === undefined)
				try {
					document = await readRegistry(
						`${REGISTRY}/${encodeURIComponent(name)}`,
						{},
						io,
					);
				} catch (error) {
					unread = error instanceof Error ? error.message : String(error);
					failure = unread;
				}
			for (const version of wanted)
				readings.set(
					`${name}@${version}`,
					unread === undefined
						? publishedAt(document, version)
						: { kind: "unknown", why: unread },
				);
		}
	};
	await Promise.all(Array.from({ length: CONCURRENT_READS }, work));
	return readings;
}

export async function agedExceptions(
	head: Lockfile,
	exceptions: readonly AgeException[],
	nowMs: number,
	io: AdvisoryIo = defaultIo,
): Promise<string[]> {
	const readings = await readPublishTimes(exceptions.map(exceptionKey), io);
	return exceptions.flatMap((exception) => {
		const key = exceptionKey(exception);
		if (!head.packages.has(key))
			return [`the exception for ${key} matches nothing in ${LOCKFILE}`];
		const reading = readings.get(key);
		if (reading?.kind === "unknown")
			throw new Error(`could not read when ${key} came out: ${reading.why}`);
		return reading?.kind === "published" && nowMs - reading.at >= MINIMUM_AGE_MS
			? [`the exception for ${key} is no longer needed: it is a week old`]
			: [];
	});
}

export type ReleaseAgeInputs = Readonly<{
	base: string;
	head: string;
	exceptions: readonly AgeException[];
	nowMs: number;
	log: (line: string) => void;
}>;

export async function checkReleaseAge(
	inputs: ReleaseAgeInputs,
	io: AdvisoryIo = defaultIo,
): Promise<0 | 1 | 2> {
	const { exceptions, nowMs, log } = inputs;
	const head = parseLockfile(inputs.head);
	const added = addedPackages(parseLockfile(inputs.base), head);
	const outside = added.filter(
		(key) => !comesFromRegistry(head.packages.get(key)),
	);
	const excepted = new Set(exceptions.map(exceptionKey));
	const read = added.filter(
		(key) => !outside.includes(key) && !excepted.has(key),
	);
	const refused = [
		...outside.map((key) => `${key}: does not come from the npm registry`),
		...exceptions
			.map(exceptionKey)
			.filter((key) => !head.packages.has(key))
			.map((key) => `${key}: has an exception but is not in ${LOCKFILE}`),
	];
	const unknown: string[] = [];
	const readings = await readPublishTimes(read, io);
	for (const key of read) {
		const reading = readings.get(key);
		if (reading?.kind === "published") {
			if (nowMs - reading.at < MINIMUM_AGE_MS)
				refused.push(
					`${key}: published ${new Date(reading.at).toISOString()}, passes from ${new Date(reading.at + MINIMUM_AGE_MS).toISOString()}`,
				);
		} else if (reading?.kind === "missing")
			refused.push(`${key}: ${reading.why}`);
		else unknown.push(`${key}: ${reading?.why ?? "not read"}`);
	}
	log(
		`${added.length} package version(s) added to ${LOCKFILE}: ${refused.length} refused, ${unknown.length} unknown, ${added.length - read.length - outside.length} excepted`,
	);
	if (refused.length > 0) {
		log(
			`Refused. A new version must have been on npm for ${MINIMUM_AGE_DAYS} days:`,
		);
		for (const line of refused) log(`- ${line}`);
		log(
			"See docs/development/agent-tooling.md (seven-day wait) for how to pick older versions or record a security exception.",
		);
	}
	if (unknown.length > 0) {
		log("Unknown. The registry could not be read, so nothing was proven:");
		for (const line of unknown) log(`- ${line}`);
		log("Run the job again once the registry answers.");
	}
	if (refused.length > 0) return 1;
	return unknown.length > 0 ? 2 : 0;
}

export function readAgeExceptions(
	cue: string,
	file: string = EXCEPTIONS_CUE,
): AgeException[] {
	return readCueExceptions<AgeException>(cue, file);
}

function lockfileAt(commit: string): string {
	return execFileSync(
		"git",
		["show", "--end-of-options", `${commit}:${LOCKFILE}`],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const { values } = parseArgs({
		options: {
			base: { type: "string" },
			head: { type: "string" },
			"as-of": { type: "string" },
		},
	});
	const nowMs = values["as-of"] ? Date.parse(values["as-of"]) : Date.now();
	if (!values.base || Number.isNaN(nowMs))
		throw new Error(
			"usage: release-age.mts --base=<commit> [--head=<commit>] [--as-of=<ISO time>]",
		);
	process.exitCode = await checkReleaseAge({
		base: lockfileAt(values.base),
		head: values.head
			? lockfileAt(values.head)
			: readFileSync(LOCKFILE, "utf8"),
		exceptions: readAgeExceptions(cueBinary(process.env)),
		nowMs,
		log: (line) => console.log(line),
	});
}
