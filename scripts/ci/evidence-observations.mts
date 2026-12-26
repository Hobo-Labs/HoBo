import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { REPO_ROOT } from "../lib/workspace-packages.mts";
import {
	asList,
	asObject,
	asText,
	type JsonObject,
	parseJson,
} from "./ci-health.mts";

const OBSERVATIONS_CUE = join(
	import.meta.dirname,
	"data-models",
	"provider_evidence.cue",
);
const OWN_FILES = "https://github.com/Hobo-Labs/HoBo/blob/main/";
const REGISTRY = "https://registry.npmjs.org";
const DAY_MS = 86_400_000;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_DELAYS_MS = [2_000, 10_000];
const CONCURRENT_READS = 6;
const CHECKED_DATE =
	/\b(?:\w*CHECKED(?:_AT)?|checkedAt|checkedOn)\s*[:=]\s*"(\d{4}-\d{2}-\d{2})"/gu;
const PROVIDER_PACKAGE = /^packages\/internal\/providers\/[^/]+\/[^/]+/u;
const DATES_A_PRODUCT = /\bproviderEvidenceExpiresAtMs\(/u;
const BOOTSTRAP = /\bbootstrap: "([^"]+)"/gu;
const OWNER_ACCOUNT = "operator-credential";
const MICRODOLLARS = 1_000_000;
const QUOTED_PATH = /(?<![\w.:/])(?:https:\/\/[^\s/"'`]+)?(\/[^\s"'`?]+)/gu;
const PLACEHOLDER = /^(?:|\{[^{}]+\}|\$[A-Z_]+)$/u;
const GONE = [404, 410];
const ENTITIES = new Map([
	["amp", "&"],
	["apos", "'"],
	["gt", ">"],
	["lt", "<"],
	["nbsp", " "],
	["quot", '"'],
]);

export type Observation = Readonly<{
	checkedAt: string;
	readBy?: "agent" | "person";
	read?: string;
	quotes?: readonly string[];
	npm?: Readonly<{ name: string; latest: string }>;
	usdPerMinute?: Readonly<Record<string, number>>;
}>;

export type RunnerPrice = Readonly<{
	id: string;
	source: string;
	observedAt: string;
	usdPerMinute: string;
}>;

export type Observations = Readonly<
	Record<string, Readonly<Record<string, Observation>>>
>;

export type RecordedCall = Readonly<{ method: string; path: string }>;

export type RecordedCalls = Readonly<Record<string, readonly RecordedCall[]>>;

export type CitedSource = Readonly<{
	directory: string;
	url: string;
	checkedAt: string;
}>;

export type SourceFinding = Readonly<{
	directory: string;
	url: string;
	kind: "changed" | "unobserved" | "unread";
	why: string;
}>;

export type SourceIo = Readonly<{
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	wait: (ms: number) => Promise<void>;
}>;

type Page = Readonly<{ text: string } | { gone: number }>;

type Reading =
	| Readonly<{ kind: "holds" }>
	| Readonly<{ kind: "changed" | "unread"; why: string }>;

const defaultIo: SourceIo = { fetch, wait: (ms) => delay(ms) };

function exported(cueBinary: string, cueFile: string, field: string): string {
	return execFileSync(
		cueBinary,
		["export", resolve(cueFile), `--expression=${field}`, "--out", "json"],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
}

export function readObservations(
	cueBinary: string,
	cueFile: string = OBSERVATIONS_CUE,
): Observations {
	return JSON.parse(
		exported(cueBinary, cueFile, "observations"),
	) as Observations;
}

export function readRecordedCalls(
	cueBinary: string,
	root: string = REPO_ROOT,
): RecordedCalls {
	const contracts = new Set(
		globSync("packages/internal/providers/*/*/contracts/*.pact.json", {
			cwd: root,
		}),
	);
	const recorded = asObject(
		parseJson(exported(cueBinary, OBSERVATIONS_CUE, "recordedCalls")),
	);
	return Object.fromEntries(
		Object.entries(recorded ?? {}).map(([directory, contract]) => {
			const file = `${directory}/${asText(contract)}`;
			if (!contracts.has(file)) throw new Error(`${file} does not exist`);
			return [directory, requestsOf(readFileSync(join(root, file), "utf8"))];
		}),
	);
}

function requestsOf(contract: string): RecordedCall[] {
	return asList(asObject(parseJson(contract))?.interactions).map((entry) => {
		const request = asObject(asObject(entry)?.request);
		const method = asText(request?.method);
		const path = asText(request?.path);
		if (method === undefined || path === undefined)
			throw new Error("a recorded call has no method or path");
		return { method, path };
	});
}

function withoutElement(html: string, name: string): string {
	const [first = "", ...rest] = html.split(new RegExp(`<${name}\\b`, "iu"));
	const close = new RegExp(`</${name}\\s*>`, "iu");
	return [
		first,
		...rest.map((part) => part.split(close).slice(1).join("")),
	].join("");
}

export function visibleText(body: string): string {
	return withoutElement(withoutElement(body, "script"), "style")
		.replace(/<[^<>]*>/gu, "")
		.replace(/&#(x?)([0-9a-f]+);/giu, (whole, hex, digits) => {
			const code = Number.parseInt(digits, hex ? 16 : 10);
			return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		})
		.replace(/&(\w+);/gu, (whole, name) => ENTITIES.get(name) ?? whole)
		.replace(/\s+/gu, "");
}

function release(version: string): readonly number[] | undefined {
	return /^\d+\.\d+\.\d+$/u.test(version)
		? version.split(".").map(Number)
		: undefined;
}

function isNewer(version: string, than: string): boolean {
	const left = release(version);
	const right = release(than);
	if (left === undefined || right === undefined) return false;
	const at = left.findIndex((part, index) => part !== right[index]);
	return at >= 0 && (left[at] ?? 0) > (right[at] ?? 0);
}

export function npmReading(
	document: JsonObject | undefined,
	npm: NonNullable<Observation["npm"]>,
	checkedAt: string,
): Reading {
	const times = Object.entries(asObject(document?.time) ?? {}).map(
		([version, at]) => ({ version, at: Date.parse(asText(at) ?? "") }),
	);
	const dayStart = Date.parse(`${checkedAt}T00:00:00Z`);
	const recorded = times.find(({ version }) => version === npm.latest);
	if (!recorded || !(recorded.at < dayStart + DAY_MS))
		return {
			kind: "changed",
			why: `npm had not published ${npm.name}@${npm.latest} on ${checkedAt}`,
		};
	const newest = times
		.filter(({ version, at }) => at < dayStart && release(version))
		.reduce(
			(best, { version }) => (isNewer(version, best) ? version : best),
			npm.latest,
		);
	return newest === npm.latest
		? { kind: "holds" }
		: {
				kind: "changed",
				why: `the latest ${npm.name} on ${checkedAt} was ${newest}, not ${npm.latest}`,
			};
}

async function readPage(url: string, io: SourceIo): Promise<Page> {
	if (url.startsWith(OWN_FILES))
		return {
			text: readFileSync(join(REPO_ROOT, url.slice(OWN_FILES.length)), "utf8"),
		};
	let failure = "";
	for (const wait of [0, ...RETRY_DELAYS_MS]) {
		if (wait > 0) await io.wait(wait);
		try {
			const response = await io.fetch(url, {
				headers: { "User-Agent": "hobo-provider-evidence" },
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			if (response.ok) return { text: await response.text() };
			if (GONE.includes(response.status)) return { gone: response.status };
			failure = `it answered ${response.status}`;
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
	}
	throw new Error(failure);
}

async function readSource(
	url: string,
	{ checkedAt, read, quotes = [], npm }: Observation,
	io: SourceIo,
): Promise<Reading> {
	try {
		const page = await readPage(
			npm ? `${REGISTRY}/${encodeURIComponent(npm.name)}` : (read ?? url),
			io,
		);
		if ("gone" in page)
			return { kind: "changed", why: `it answered ${page.gone}` };
		if (npm) return npmReading(asObject(parseJson(page.text)), npm, checkedAt);
		const text = visibleText(page.text);
		const missing = quotes.filter(
			(quote) => !text.includes(quote.replace(/\s+/gu, "")),
		);
		return missing.length === 0
			? { kind: "holds" }
			: {
					kind: "changed",
					why: `it no longer says ${missing.map((quote) => JSON.stringify(quote)).join(", ")}`,
				};
	} catch (error) {
		return {
			kind: "unread",
			why: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function sourceFindings(
	cited: readonly CitedSource[],
	observations: Observations,
	io: SourceIo = defaultIo,
): Promise<SourceFinding[]> {
	const findings: SourceFinding[] = [];
	const queue = [...cited];
	const work = async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const { directory, url, checkedAt } = next;
			const observation = observations[directory]?.[url];
			if (
				observation === undefined ||
				Date.parse(checkedAt) > Date.parse(observation.checkedAt)
			) {
				findings.push({
					directory,
					url,
					kind: "unobserved",
					why: observation
						? `the package dates it ${checkedAt}, but what it said was recorded on ${observation.checkedAt}`
						: "nothing records what it said",
				});
				continue;
			}
			const reading = await readSource(url, observation, io);
			if (reading.kind !== "holds")
				findings.push({ directory, url, ...reading });
		}
	};
	await Promise.all(Array.from({ length: CONCURRENT_READS }, work));
	for (const [directory, sources] of Object.entries(observations))
		for (const url of Object.keys(sources))
			if (
				!cited.some(
					(source) => source.directory === directory && source.url === url,
				)
			)
				findings.push({
					directory,
					url,
					kind: "unobserved",
					why: "no dated product cites it; delete the record",
				});
	return findings.sort((a, b) =>
		`${a.directory} ${a.url}` < `${b.directory} ${b.url}` ? -1 : 1,
	);
}

export function providerSources(
	root: string = REPO_ROOT,
): Readonly<Record<string, string>> {
	return Object.fromEntries(
		globSync("packages/internal/providers/**/src/**/*.ts", {
			cwd: root,
			exclude: (path) => /(?:^|\/)(?:node_modules|dist)$/u.test(path),
		}).map((file) => [file, readFileSync(join(root, file), "utf8")]),
	);
}

export function unofferedSources(
	sources: Readonly<Record<string, string>>,
	observations: Observations,
	cited: readonly CitedSource[],
): CitedSource[] {
	return Object.entries(observations).flatMap(([directory, records]) =>
		Object.entries(records).flatMap(([url, { checkedAt }]) =>
			!cited.some(
				(source) => source.directory === directory && source.url === url,
			) &&
			Object.entries(sources).some(
				([file, text]) =>
					file.startsWith(`${directory}/`) && text.includes(`"${url}"`),
			)
				? [{ directory, url, checkedAt }]
				: [],
		),
	);
}

function datedPackages(sources: Readonly<Record<string, string>>): string[] {
	return Object.entries(sources).flatMap(([file, text]) =>
		DATES_A_PRODUCT.test(text) ? (PROVIDER_PACKAGE.exec(file) ?? []) : [],
	);
}

export function unrecordedDates(
	sources: Readonly<Record<string, string>>,
	observations: Observations,
): string[] {
	const directories = new Set([
		...Object.keys(observations),
		...datedPackages(sources),
	]);
	return [...directories].flatMap((directory) => {
		const latest = Math.max(
			...Object.values(observations[directory] ?? {}).map(({ checkedAt }) =>
				Date.parse(checkedAt),
			),
		);
		return Object.entries(sources)
			.filter(([file]) => file.startsWith(`${directory}/`))
			.flatMap(([file, text]) =>
				[...text.matchAll(CHECKED_DATE)].flatMap(([, date = ""]) =>
					Date.parse(date) <= latest
						? []
						: [`${file}: nothing records what a source said on ${date}`],
				),
			);
	});
}

const inMicrodollars = (usd: number) =>
	Math.ceil(Number((usd * MICRODOLLARS).toFixed(3)));

export function unrecordedPrices(
	prices: readonly RunnerPrice[],
	recorded: Readonly<Record<string, Observation>>,
): string[] {
	const unrecorded = prices.flatMap(
		({ id, source, observedAt, usdPerMinute }) => {
			const record = recorded[source];
			const usd = record?.usdPerMinute?.[id];
			if (record === undefined || usd === undefined)
				return [`${id}: nothing records its price at ${source}`];
			const date = observedAt.slice(0, 10);
			return [
				...(inMicrodollars(usd) === inMicrodollars(Number(usdPerMinute))
					? []
					: [
							`${id}: the catalog says $${usdPerMinute} a minute, but $${usd} was recorded at ${source}`,
						]),
				...(Date.parse(date) <= Date.parse(record.checkedAt)
					? []
					: [`${id}: nothing records what ${source} said on ${date}`]),
			];
		},
	);
	const unused = Object.entries(recorded).flatMap(([source, record]) =>
		Object.keys(record.usdPerMinute ?? {}).flatMap((id) =>
			prices.some((price) => price.id === id && price.source === source)
				? []
				: [`${id}: no runner has this price at ${source}; delete it`],
		),
	);
	return [...unrecorded, ...unused];
}

function documents(quote: string, { method, path }: RecordedCall): boolean {
	if (method === "SPAWN") {
		const command = `npx ${path.replace(/@[\d.]+/u, "")}`;
		return `${quote.replace(/\s+/gu, " ")} `.includes(`${command} `);
	}
	const called = path.split("/").slice(1);
	return [...quote.matchAll(QUOTED_PATH)].some(([, template = ""]) => {
		const segments = template.split("/").slice(1);
		return (
			segments.length === called.length &&
			segments.every(
				(segment, index) =>
					segment === called[index] || PLACEHOLDER.test(segment),
			)
		);
	});
}

export function guestsWithoutCalls(
	sources: Readonly<Record<string, string>>,
	calls: RecordedCalls,
): string[] {
	return [...new Set(datedPackages(sources))]
		.filter((directory) => {
			const bootstraps = Object.entries(sources)
				.filter(([file]) => file.startsWith(`${directory}/`))
				.flatMap(([, text]) =>
					[...text.matchAll(BOOTSTRAP)].map(([, bootstrap]) => bootstrap),
				);
			const needsAccount =
				bootstraps.length > 0 &&
				bootstraps.every((bootstrap) => bootstrap === OWNER_ACCOUNT);
			return !needsAccount && (calls[directory] ?? []).length === 0;
		})
		.map(
			(directory) =>
				`${directory}: recordedCalls names no contract with a call`,
		);
}

export function undocumentedCalls(
	calls: RecordedCalls,
	observations: Observations,
): string[] {
	return Object.entries(calls).flatMap(([directory, requests]) => {
		const quotes = Object.values(observations[directory] ?? {}).flatMap(
			(observation) => observation.quotes ?? [],
		);
		return [
			...new Set(
				requests
					.filter((call) => !quotes.some((quote) => documents(quote, call)))
					.map(
						({ method, path }) =>
							`${directory}: no cited page is recorded as documenting ${method} ${path}`,
					),
			),
		];
	});
}
