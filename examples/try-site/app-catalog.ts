import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { CLOUDFLARE_DOCUMENTED_CLAIM_WINDOW_MINUTES } from "@hobo/cloud-cloudflare";
import { STANDARD_RECIPE_TERMS } from "@hobo/cloud-defaults/deployment-recipes";
import { CueConstraintError, type CueViolation } from "@hobo/core/cue";
import {
	type ParsedExecutionEvidence,
	type ParsedTestRun,
	type RunSubject,
	verifiedLiveRun,
} from "@hobo/core/execution-evidence";
import {
	checkTestRun,
	parseExecutionEvidence,
} from "@hobo/core/execution-evidence-schemas";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";
import { JWT_DETECTOR, PRIVATE_KEY_DETECTOR } from "@hobo/redaction";
import {
	containsProviderCredential,
	DATABASE_CREDENTIAL_URL,
	PREFIXED_ACCESS_TOKEN,
} from "@hobo/secrets-locators/credential-patterns";

import {
	checkAppListing,
	checkMissingFeature,
	checkProbed,
	checkProvenFeature,
	checkTestedResources,
	checkUnprobed,
	checkUntestedResources,
	type ParsedAppListing,
} from "./src/_generated/cue/app_catalog/parse.js";

const LISTING_VERSION = "hobo.app-listing/v1";
const LISTINGS = "examples/try-site/listings";
const RUNS = "examples/try-site/test-runs";
const credentialPatterns = [
	PREFIXED_ACCESS_TOKEN,
	DATABASE_CREDENTIAL_URL,
	/\b(?:ASIA[A-Z0-9]{16}|AIza[\w-]{35}|npm_[A-Za-z0-9]{36})/u,
	/:\/\/[^\s/@]+@/u,
	/\bbearer\s+(?=\S*\d)\S{8,}/iu,
	/(?:password|secret|token|key)["']?\s*[:=]\s*["']?(?!owner:\/\/)(?=\S*\d)\S{6,}/iu,
	JWT_DETECTOR,
	PRIVATE_KEY_DETECTOR,
];
const recipeIds: ReadonlySet<string> = new Set(
	STANDARD_RECIPE_TERMS.map(({ id }) => id),
);

export type ListingSource = { readonly file: string; readonly text: string };
export type ReadDocument = (file: string) => Promise<string | undefined>;
export type DigestSource = (file: string) => Promise<string | undefined>;
export type RecordedRuns = {
	readonly runs: readonly ListingSource[];
	readonly digestSource: DigestSource;
};
export type CatalogProblem = {
	readonly file: string;
	readonly path: string;
	readonly message: string;
};
export type CatalogTarget = Omit<
	ParsedAppListing["targets"][number],
	"evidence"
> & {
	readonly evidence: ParsedExecutionEvidence;
	readonly deploy: boolean;
	readonly version?: string;
	readonly run?: ParsedTestRun;
};
export type OwnershipTerm = {
	readonly recipe: string;
	readonly provider: string;
	readonly claimWithinMinutes: number;
	readonly unclaimed:
		| (typeof STANDARD_RECIPE_TERMS)[number]["yards"][number]["lease"]["cleanupPolicy"]
		| "provider-deletes";
};
export type CatalogApp = Omit<ParsedAppListing, "targets" | "developer"> & {
	readonly targets: readonly CatalogTarget[];
	readonly developer?: NonNullable<ParsedAppListing["developer"]> & {
		readonly ownership: readonly OwnershipTerm[];
	};
};
export type AppCatalog = {
	readonly schemaVersion: "hobo.app-catalog/v1";
	readonly apps: readonly CatalogApp[];
};

export class AppCatalogError extends Error {
	readonly problems: readonly CatalogProblem[];

	constructor(problems: readonly CatalogProblem[]) {
		super(
			problems
				.map(({ file, path: at, message }) => `${file}#${at} ${message}`)
				.join("\n"),
		);
		this.name = "AppCatalogError";
		this.problems = problems;
	}
}

type Report = (path: string, message: string) => void;

function reportSecrets(value: JsonValue, at: string, report: Report): void {
	if (isJsonString(value)) {
		if (
			containsProviderCredential(value) ||
			credentialPatterns.some((pattern) => value.search(pattern) !== -1)
		)
			report(
				at,
				"looks like a credential; keep it in the owner store and write owner://NAME here",
			);
		return;
	}
	if (!isJsonArray(value) && !isJsonObject(value)) return;
	for (const [key, child] of Object.entries(value))
		reportSecrets(child, `${at}/${key}`, report);
}

function headingAnchors(markdown: string): ReadonlySet<string> {
	return new Set(
		[...markdown.matchAll(/^#{1,6} +(.+?)[ #]*$/gmu)].map(([, heading = ""]) =>
			heading
				.toLowerCase()
				.replace(/[^a-z0-9\s_-]/gu, "")
				.trim()
				.replace(/\s/gu, "-"),
		),
	);
}

function reportRepeats(
	values: readonly string[],
	at: (index: number) => string,
	report: Report,
): void {
	for (const [index, value] of values.entries()) {
		const first = values.indexOf(value);
		if (first !== index)
			report(at(index), `repeats "${value}" from ${at(first)}`);
	}
}

const claimWindowMinutes: ReadonlyMap<string, number> = new Map([
	["cloudflare", CLOUDFLARE_DOCUMENTED_CLAIM_WINDOW_MINUTES],
]);

const ownershipTerms = (recipes: readonly string[]): OwnershipTerm[] =>
	STANDARD_RECIPE_TERMS.filter(({ id }) => recipes.includes(id)).flatMap(
		({ id, yards }) =>
			yards.map(({ providerId, lease }) => {
				const leaseMinutes = lease.claimByMsFromStart / 60_000;
				const providerMinutes =
					claimWindowMinutes.get(providerId) ?? leaseMinutes;
				const providerFirst = providerMinutes < leaseMinutes;
				return {
					recipe: id,
					provider: providerId,
					claimWithinMinutes: providerFirst ? providerMinutes : leaseMinutes,
					unclaimed: providerFirst ? "provider-deletes" : lease.cleanupPolicy,
				};
			}),
	);

function parseTargets(
	listing: ParsedAppListing,
	report: Report,
): CatalogTarget[] {
	return listing.targets.flatMap((target, index) => {
		if (target.evidence.run !== undefined) {
			report(
				`/targets/${index}/evidence/run`,
				`comes from a recorded run in ${RUNS}; remove it here`,
			);
			return [];
		}
		try {
			const evidence = parseExecutionEvidence(target.evidence);
			const deploy =
				evidence.availability === "available" ||
				evidence.availability === "credential-required";
			return [{ ...target, evidence, deploy }];
		} catch (error) {
			if (!(error instanceof CueConstraintError)) throw error;
			for (const { path: at, message } of error.violations)
				report(`/targets/${index}/evidence${at}`, message);
			return [];
		}
	});
}

async function checkReferences(
	listing: ParsedAppListing,
	readDocument: ReadDocument,
	report: Report,
): Promise<void> {
	for (const [index, recipe] of listing.recipes.entries())
		if (!recipeIds.has(recipe))
			report(`/recipes/${index}`, `names no shipped recipe: ${recipe}`);
	reportRepeats(listing.recipes, (index) => `/recipes/${index}`, report);

	const targets = listing.targets.map(({ id }) => id);
	reportRepeats(targets, (index) => `/targets/${index}/id`, report);
	const checkTarget = (at: string, target: string) => {
		if (!targets.some((id) => id === target))
			report(at, `names no target in this listing: ${target}`);
	};
	if (listing.health.status === "probed")
		for (const [index, { target }] of listing.health.probes.entries())
			checkTarget(`/health/probes/${index}/target`, target);
	if (listing.minimumResources.status === "tested")
		checkTarget("/minimumResources/target", listing.minimumResources.target);

	for (const [index, { options, standard }] of listing.setup.entries())
		if (!options.some((option) => option === standard))
			report(`/setup/${index}/standard`, "is not one of the options");

	reportRepeats(
		(listing.backends ?? []).map(({ id }) => id),
		(index) => `/backends/${index}/id`,
		report,
	);

	const { path: document, section } = listing.support;
	const markdown = await readDocument(document);
	if (markdown === undefined)
		report("/support/path", `names no file in the repository: ${document}`);
	else if (section !== undefined && !headingAnchors(markdown).has(section))
		report("/support/section", `names no heading in ${document}: ${section}`);
}

type CheckVariant = (
	value: JsonValue | undefined,
) =>
	| { readonly ok: true }
	| { readonly ok: false; readonly violations: readonly CueViolation[] };

type VariantChecks = Readonly<Partial<Record<string, CheckVariant>>>;

const variants = {
	health: { probed: checkProbed, none: checkUnprobed },
	minimumResources: {
		tested: checkTestedResources,
		"not-tested": checkUntestedResources,
	},
} satisfies Partial<Record<keyof ParsedAppListing, VariantChecks>>;

const featureChecks = {
	live: checkProvenFeature,
	local: checkProvenFeature,
	planned: checkMissingFeature,
	unsupported: checkMissingFeature,
} satisfies VariantChecks;
const featureNames = ["sql", "authentication", "files", "realtime"] as const;

type VariantField = {
	readonly at: string;
	readonly value: JsonValue | undefined;
	readonly checks: VariantChecks;
};

function variantFields(listing: JsonObject): readonly VariantField[] {
	const { backends } = listing;
	return [
		{
			at: "/health",
			value: listing.health,
			checks: variants.health,
		},
		{
			at: "/minimumResources",
			value: listing.minimumResources,
			checks: variants.minimumResources,
		},
		...(isJsonArray(backends) ? backends : []).flatMap((backend, index) =>
			isJsonObject(backend)
				? featureNames
						.filter((name) => Object.hasOwn(backend, name))
						.map((name) => ({
							at: `/backends/${index}/${name}`,
							value: backend[name],
							checks: featureChecks,
						}))
				: [],
		),
	];
}

const explain = ({ keyword, message }: CueViolation) =>
	keyword === "pattern"
		? "has a form this field doesn’t allow; see examples/try-site/data-models/app_catalog.cue"
		: message;

const explainRun = ({ path: at, keyword, message }: CueViolation) => {
	if (keyword !== "pattern") return message;
	return at.startsWith("/artifacts/")
		? "needs a resolved digest, as in name@sha256:…"
		: "has a form a public run record doesn’t allow; see #TestRun in packages/internal/core/kernel/data-models/execution_evidence.cue";
};

function reportVariant(
	value: JsonValue | undefined,
	checks: VariantChecks,
	at: string,
	report: Report,
): void {
	const status = isJsonObject(value) ? value.status : undefined;
	const names = Object.keys(checks);
	const chosen = names.find((name) => name === status);
	const checked = chosen === undefined ? undefined : checks[chosen]?.(value);
	if (!checked) report(`${at}/status`, `must be ${names.join(" or ")}`);
	else if (!checked.ok)
		for (const violation of checked.violations)
			report(at + violation.path, explain(violation));
}

function parseJson(text: string, report: Report): JsonValue | undefined {
	try {
		return JSON.parse(text);
	} catch {
		report("", "is not valid JSON");
		return undefined;
	}
}

function hasSecrets(value: JsonValue, report: Report): boolean {
	let leaked = false;
	reportSecrets(value, "", (at, message) => {
		leaked = true;
		report(at, message);
	});
	return leaked;
}

function parseListing(
	text: string,
	report: Report,
): ParsedAppListing | undefined {
	const value = parseJson(text, report);
	if (value === undefined) return undefined;
	if (!isJsonObject(value) || value.schemaVersion !== LISTING_VERSION) {
		report(
			"/schemaVersion",
			`is not supported; this catalog reads ${LISTING_VERSION}`,
		);
		return undefined;
	}
	if (hasSecrets(value, report)) return undefined;
	const checked = checkAppListing(value);
	if (checked.ok) return checked.value;
	const inside = ({ path: at }: CueViolation, field: string) =>
		at === field || at.startsWith(`${field}/`);
	const remaining = new Set(checked.violations);
	for (const { at, value: field, checks } of variantFields(value)) {
		const found = checked.violations.filter((item) => inside(item, at));
		if (found.length === 0) continue;
		for (const item of found) remaining.delete(item);
		reportVariant(field, checks, at, report);
	}
	for (const item of remaining) report(item.path, explain(item));
	return undefined;
}

function parseRun(text: string, report: Report): ParsedTestRun | undefined {
	const value = parseJson(text, report);
	if (value === undefined || hasSecrets(value, report)) return undefined;
	const checked = checkTestRun(value);
	if (checked.ok) return checked.value;
	for (const violation of checked.violations)
		report(violation.path, explainRun(violation));
	return undefined;
}

export const runFile = (app: string, target: string) =>
	`${RUNS}/${app}.${target}.json`;

const sha256 = (value: string | Uint8Array) =>
	createHash("sha256").update(value).digest("hex");

async function targetVersion(
	source: NonNullable<CatalogTarget["source"]>,
	digestSource: DigestSource,
	report: (index: number, message: string) => void,
): Promise<string | undefined> {
	const digests = await Promise.all(source.map(digestSource));
	for (const [index, digest] of digests.entries())
		if (digest === undefined)
			report(index, `names no file in the repository: ${source[index]}`);
	const files = source.map((file, index) => `${digests[index]}  ${file}\n`);
	return digests.includes(undefined)
		? undefined
		: `sha256:${sha256(files.sort().join(""))}`;
}

async function withRuns(
	{ file, app }: ListedApp,
	runs: ReadonlyMap<string, ParsedTestRun>,
	digestSource: DigestSource,
	report: (file: string, path: string, message: string) => void,
): Promise<CatalogApp> {
	const targets = await Promise.all(
		app.targets.map(async (target, index): Promise<CatalogTarget> => {
			const version =
				target.source &&
				(await targetVersion(target.source, digestSource, (at, message) =>
					report(file, `/targets/${index}/source/${at}`, message),
				));
			const name = runFile(app.id, target.id);
			const run = runs.get(name);
			if (run && !target.source)
				report(name, "", `needs a source list on this target in ${file}`);
			if (run && run.target !== target.id)
				report(name, "/target", `ran on another target than ${target.id}`);
			if (run && run.mode !== target.evidence.mode)
				report(
					name,
					"/mode",
					`is ${run.mode}, but ${file} lists this target as ${target.evidence.mode}`,
				);
			if (version === undefined) return target;
			const { mode, availability } = target.evidence;
			const subject: RunSubject = { mode, target: target.id, version };
			const live = verifiedLiveRun(run, subject);
			return {
				...target,
				version,
				...(run && { run }),
				...(live && {
					evidence: parseExecutionEvidence({ mode, availability, run: live }),
				}),
			};
		}),
	);
	return { ...app, targets };
}

type ListedApp = { readonly file: string; readonly app: CatalogApp };

export async function buildAppCatalog(
	sources: readonly ListingSource[],
	readDocument: ReadDocument,
	recorded: RecordedRuns,
): Promise<AppCatalog> {
	const problems: CatalogProblem[] = [];
	const listed: ListedApp[] = [];
	for (const { file, text } of sources) {
		const report: Report = (at, message) =>
			problems.push({ file, path: at, message });
		const listing = parseListing(text, report);
		if (!listing) continue;
		await checkReferences(listing, readDocument, report);
		const { developer, ...described } = listing;
		listed.push({
			file,
			app: {
				...described,
				targets: parseTargets(listing, report),
				...(developer && {
					developer: {
						...developer,
						ownership: ownershipTerms(listing.recipes),
					},
				}),
			},
		});
	}
	const reportShared = (at: string, key: (app: CatalogApp) => string): void => {
		const firstFile = new Map<string, string>();
		for (const { file, app } of listed) {
			const value = key(app);
			const first = firstFile.get(value);
			if (first === undefined) firstFile.set(value, file);
			else
				problems.push({
					file,
					path: at,
					message: `repeats "${value}" from ${first}`,
				});
		}
	};
	reportShared("/id", ({ id }) => id);
	reportShared("/page/anchor", ({ page }) => page.anchor);
	const report = (file: string, at: string, message: string) => {
		problems.push({ file, path: at, message });
	};
	const targetFiles = new Set(
		listed.flatMap(({ app }) =>
			app.targets.map((target) => runFile(app.id, target.id)),
		),
	);
	const runs = new Map<string, ParsedTestRun>();
	for (const { file, text } of recorded.runs) {
		if (problems.length === 0 && !targetFiles.has(file))
			report(file, "", "names no app and target in the listings");
		const run = parseRun(text, (at, message) => report(file, at, message));
		if (run) runs.set(file, run);
	}
	const apps = await Promise.all(
		listed.map((entry) => withRuns(entry, runs, recorded.digestSource, report)),
	);
	if (problems.length > 0) throw new AppCatalogError(problems);
	return {
		schemaVersion: "hobo.app-catalog/v1",
		apps: apps.sort(
			(a, b) => a.page.order - b.page.order || (a.id < b.id ? -1 : 1),
		),
	};
}

async function readJsonFiles(
	repoRoot: string,
	directory: string,
): Promise<ListingSource[]> {
	const names = await readdir(path.join(repoRoot, directory)).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		},
	);
	const files = names.filter((file) => file.endsWith(".json")).sort();
	return Promise.all(
		files.map(async (file) => ({
			file: `${directory}/${file}`,
			text: await readFile(path.join(repoRoot, directory, file), "utf8"),
		})),
	);
}

const digestFile = (file: string) =>
	readFile(file).then(sha256, () => undefined);

export async function loadAppCatalog(repoRoot: string): Promise<AppCatalog> {
	const [listings, runs] = await Promise.all([
		readJsonFiles(repoRoot, LISTINGS),
		readJsonFiles(repoRoot, RUNS),
	]);
	return buildAppCatalog(
		listings,
		(file) =>
			readFile(path.join(repoRoot, file), "utf8").catch(() => undefined),
		{
			runs,
			digestSource: (file) => digestFile(path.join(repoRoot, file)),
		},
	);
}
