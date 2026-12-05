import { readFileSync } from "node:fs";
import {
	eligibleJobs,
	JOB_MATCHERS,
	type JobMatcher,
	pickJob,
	type QueuedJob,
	starvedWithCapacity,
} from "./pool-routing.mts";

type RawJob = {
	id?: number | string;
	name?: string;
	labels?: string[];
	created_at?: string;
	event?: string;
};

function option(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at === -1 ? undefined : process.argv[at + 1];
}

function integerOption(name: string, fallback: number): number {
	const value = option(name);
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0)
		throw new Error(`--${name} must be a non-negative integer`);
	return parsed;
}

function readJobs(): QueuedJob[] {
	const text = readFileSync(0, "utf8").trim();
	if (text === "") return [];
	const raws: RawJob[] = text.startsWith("[")
		? (JSON.parse(text) as RawJob[])
		: text
				.split("\n")
				.filter((line) => line.trim() !== "")
				.map((line) => JSON.parse(line) as RawJob);
	return raws.map((raw) => {
		const createdAtMs = Date.parse(raw.created_at ?? "");
		if (!Number.isFinite(createdAtMs))
			throw new Error(`job ${raw.id ?? "?"} has no readable created_at`);
		const base: QueuedJob = {
			name: raw.name ?? "",
			labels: raw.labels ?? [],
			createdAtMs,
		};
		if (raw.id !== undefined && raw.event !== undefined)
			return { ...base, id: raw.id, event: raw.event };
		if (raw.id !== undefined) return { ...base, id: raw.id };
		if (raw.event !== undefined) return { ...base, event: raw.event };
		return base;
	});
}

function matcherFor(name: string | undefined): JobMatcher {
	const base = baseMatcher(name);
	const minAge = option("min-age");
	return minAge === undefined
		? base
		: { ...base, minAgeSeconds: integerOption("min-age", base.minAgeSeconds) };
}

function baseMatcher(name: string | undefined): JobMatcher {
	const matcher = (JOB_MATCHERS as Record<string, JobMatcher>)[name ?? ""];
	if (matcher === undefined)
		throw new Error(
			`--matcher must be one of ${Object.keys(JOB_MATCHERS).join(", ")}`,
		);
	return matcher;
}

const command = process.argv[2];
const nowMs = integerOption("now-ms", Date.now());
if (command === "pick") {
	const picked = pickJob(readJobs(), matcherFor(option("matcher")), nowMs);
	if (picked !== undefined)
		console.log(
			JSON.stringify({
				id: picked.id ?? null,
				event: picked.event ?? null,
				ageSeconds: Math.floor((nowMs - picked.createdAtMs) / 1000),
			}),
		);
} else if (command === "count") {
	console.log(
		eligibleJobs(readJobs(), matcherFor(option("matcher")), nowMs).length,
	);
} else if (command === "starved") {
	const input = {
		freeSlots: integerOption("free", 0),
		eligibleJobs: integerOption("eligible", 0),
		ticksWithoutLaunch: integerOption("ticks", 0),
	};
	if (starvedWithCapacity(input)) {
		console.error(
			`STARVED_WITH_CAPACITY: ${input.freeSlots} free slot(s), ${input.eligibleJobs} eligible job(s), no launch for ${input.ticksWithoutLaunch} tick(s)`,
		);
		process.exit(3);
	}
} else {
	console.error(
		"usage: pick-job.mts pick|count --matcher <name> | starved --free N --eligible N --ticks N",
	);
	process.exit(2);
}
