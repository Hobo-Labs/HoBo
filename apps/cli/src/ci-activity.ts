import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fromJson, fromJsonString } from "@bufbuild/protobuf";
import type { CredentialResolver } from "@hobo/cd-core";
import {
	ACTIVITY_OUTCOMES,
	ACTIVITY_PAGE_MAX,
	type ActivityCursor,
	type ActivityEntry,
	type ActivityOutcome,
	activityFeed,
	type JobFact,
	JobFactSchema,
	type JobReceipt,
	type JobReceiptSources,
	jobReceipt,
	parseRunnerRouteEvent,
	type ReceiptUnknown,
	type RunnerRouteEvent,
	SnapshotSchema,
} from "@hobo/ci-core";
import { loadCiProjectFromDirectory } from "@hobo/ci-gh-actions/cli-serve";
import { hostedListRate } from "@hobo/ci-gh-actions/runner-financial-catalog";
import { githubRunnerCatalog } from "@hobo/ci-gh-actions/runner-order-catalog";
import {
	parseSecretSource,
	readSecretSource,
	type SecretSource,
	secretOption,
	UsageError,
} from "@hobo/cli-shell";
import type { CommandResult } from "@hobo/commands";
import { z } from "zod";
import { CiRepositoryLinkSchema } from "./_generated/composition_pb.js";
import type { CiCommand, CiCommandContext } from "./ci-commands.js";
import { loadOptionalHoboRelays } from "./config/hobo-config.js";
import { defaultHoboHome } from "./hobo-home.js";

const DAY_MS = 86_400_000;

// public-contract: the owner-store reference the relay read commands take the CI account credential from; owners store it under this name.
export const CI_ACCOUNT_TOKEN_REF = "owner://HOBO_CI_ACCOUNT_TOKEN";
const CREDENTIAL_SCOPE = "hobo-ci-relay-read";

export const ACTIVITY_DEFAULT_WINDOW_MS = 90 * DAY_MS;
const REQUEST_SLACK_MS = 60 * 60_000;
// public-contract: journal entries one read API page holds (the read API's most).
export const RELAY_ROUTES_PAGE = 200;
// public-contract: the deepest a read API list may be read (the read API's most).
export const RELAY_ROUTES_MAX_DEPTH = 1000;

const ACTIVITY_HELP = [
	"hobo ci activity [--repo owner/name] [--since 90d] [--runner <step>] [--outcome <outcome>]",
	"                 [--machine <id>] [--run <id>[/<attempt>]] [--limit <n>] [--cursor <next>] [--json]",
	"Each routing decision in the relay's journal: the runner it chose, why, and everything passed over.",
	"  --since    90d, 12h, 30m or a date (default 90d; a relay may keep less, the hosted relay 24 hours)",
	"  --runner   the order step or provider that took the job: machine, github, blacksmith, depot, ...",
	`  --outcome  ${ACTIVITY_OUTCOMES.join(", ")}`,
	"  --run      one run's jobs, each with a receipt: reservation, list-price estimate, observed usage",
	"Relay: --relay <https-origin>, else .hobo/ci.json, HOBO_CI_RELAY_URL, then the hobo ci setup link; credential: owner://HOBO_CI_ACCOUNT_TOKEN from the owner store session (choose_secret_store), or --token-file.",
].join("\n");

export class CiCommandStop extends Error {
	constructor(readonly result: CommandResult) {
		super(result.message);
	}
}

export function ciUsage(message: string, help: string): CiCommandStop {
	return new CiCommandStop({
		ok: false,
		status: "usage",
		code: "HOBO_CLI_USAGE",
		message: help ? `${message}\n${help}` : message,
	});
}

export function parseSince(text: string, nowMs: number): number | undefined {
	const relative = /^(\d{1,5})([dhm])$/u.exec(text.trim());
	if (relative?.[1] && relative[2]) {
		const unit =
			relative[2] === "d" ? DAY_MS : relative[2] === "h" ? 3_600_000 : 60_000;
		return nowMs - Number(relative[1]) * unit;
	}
	if (!/^\d{4}-\d{2}-\d{2}/u.test(text)) return undefined;
	const ms = Date.parse(text);
	return Number.isNaN(ms) ? undefined : ms;
}

export type RelayReadTarget = Readonly<{ origin: string; token: string }>;

function relayOrigin(value: string, allowLoopback: boolean): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw ciUsage("Select a valid HTTPS relay origin.", "");
	}
	const loopback =
		allowLoopback &&
		url.protocol === "http:" &&
		(url.hostname === "localhost" || url.hostname === "127.0.0.1");
	if (
		(url.protocol !== "https:" && !loopback) ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		throw ciUsage(
			"Select an HTTPS relay origin without a path or credentials.",
			"",
		);
	return url.origin;
}

async function savedLinkOrigin(
	context: CiCommandContext,
	root: string,
	repository: string | undefined,
): Promise<string | undefined> {
	const path = join(
		defaultHoboHome(context.env),
		"ci",
		"links",
		`${createHash("sha256").update(resolve(root)).digest("hex")}.json`,
	);
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return undefined;
	}
	let link: ReturnType<typeof fromJsonString<typeof CiRepositoryLinkSchema>>;
	try {
		link = fromJsonString(CiRepositoryLinkSchema, text.slice(0, 8192));
	} catch {
		throw ciUsage(
			"The saved CI link is invalid. Run hobo ci enable with --relay and --repo to reconnect.",
			"",
		);
	}
	if (
		repository === undefined ||
		link.repository.toLowerCase() !== repository.toLowerCase()
	)
		return undefined;
	return link.relayOrigin;
}

async function storedAccountToken(
	credentials: CredentialResolver | undefined,
): Promise<string> {
	if (credentials === undefined) return "";
	const material = await credentials
		.resolve(CI_ACCOUNT_TOKEN_REF, CREDENTIAL_SCOPE)
		.catch(() => undefined);
	return material?.token ?? "";
}

export function relayTokenSource(raw: string, option: string): SecretSource {
	try {
		return parseSecretSource(option, raw);
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		throw ciUsage(error.message, error.remediation.join("\n"));
	}
}

export async function selectRelay(
	context: CiCommandContext,
	options: Readonly<{
		relay: string | undefined;
		tokenFile: SecretSource | undefined;
		repo: string | undefined;
	}>,
): Promise<RelayReadTarget | undefined> {
	let origin: string | undefined;
	if (options.relay) origin = relayOrigin(options.relay, false);
	else {
		const local = await context
			.localRepository(options.repo)
			.catch(() => ({ root: context.flags.cwd, repository: options.repo }));
		try {
			const project = await loadCiProjectFromDirectory({
				repositoryRoot: local.root,
				env: context.env,
				hoboCiRelay: (await loadOptionalHoboRelays(local.root))?.ci,
			});
			origin = relayOrigin(
				project.environment.relayOrigin,
				project.environment.allowInsecureLoopback,
			);
		} catch (error) {
			if (error instanceof CiCommandStop) throw error;
			origin = undefined;
		}
		if (origin === undefined && context.env.HOBO_CI_RELAY_URL)
			origin = relayOrigin(context.env.HOBO_CI_RELAY_URL, false);
		if (origin === undefined) {
			const saved = await savedLinkOrigin(
				context,
				local.root,
				local.repository,
			);
			if (saved !== undefined) origin = relayOrigin(saved, false);
		}
	}
	if (origin === undefined) return undefined;
	const tokenFile = options.tokenFile;
	let token = "";
	if (tokenFile) {
		try {
			token = (
				await readSecretSource("--token-file", tokenFile, {
					cwd: context.flags.cwd,
					stdin: process.stdin,
				})
			).slice(0, 1024);
		} catch (error) {
			if (!(error instanceof UsageError)) throw error;
			throw new CiCommandStop({
				ok: false,
				status: "authentication-required",
				code: "HOBO_CI_AUTH_REQUIRED",
				message:
					"The CI account token file could not be read. Check the path given by --token-file, or pass --token-file - and paste the token on standard input.",
			});
		}
	} else token = await storedAccountToken(context.credentials);
	if (!token)
		throw new CiCommandStop({
			ok: false,
			status: "authentication-required",
			code: "HOBO_CI_AUTH_REQUIRED",
			message: `The relay account credential comes from ${CI_ACCOUNT_TOKEN_REF} in the owner's store session, and none resolved. Run HoBo MCP's choose_secret_store to connect the owner's store, then ask again. Human hobo login sessions are separate from CI account credentials.`,
			remediation: [
				"Call the HoBo MCP tool choose_secret_store for this project directory.",
				`Have the owner store the relay account credential in that store under ${CI_ACCOUNT_TOKEN_REF.slice("owner://".length)}.`,
			],
		});
	return { origin, token };
}

const RefusalJson = z.looseObject({
	error: z.string(),
	code: z.string(),
	command: z.string().optional(),
});

export async function readRelayApi(
	context: CiCommandContext,
	target: RelayReadTarget,
	path: string,
	params: URLSearchParams,
	notStored: (command: string | undefined) => CommandResult,
): Promise<string> {
	const query = params.toString();
	const url = `${target.origin}/ci/accounts/self${path}${query ? `?${query}` : ""}`;
	let response: Response;
	try {
		response = await context.fetch(url, {
			headers: {
				accept: "application/json",
				authorization: `Bearer ${target.token}`,
			},
		});
	} catch {
		throw new CiCommandStop({
			ok: false,
			status: "unavailable",
			code: "HOBO_CI_RELAY_ERROR",
			message: `The CI relay at ${target.origin} could not be reached. Nothing was changed; retry.`,
		});
	}
	const body = await response.text();
	if (response.ok) return body;
	let refusal: z.infer<typeof RefusalJson> | undefined;
	try {
		const parsed = RefusalJson.safeParse(JSON.parse(body));
		refusal = parsed.success ? parsed.data : undefined;
	} catch {
		refusal = undefined;
	}
	if (response.status === 404 && refusal?.code === "not-stored-here")
		throw new CiCommandStop(notStored(refusal.command));
	if (response.status === 401 || response.status === 403)
		throw new CiCommandStop({
			ok: false,
			status: "authentication-required",
			code: "HOBO_CI_AUTH_REQUIRED",
			message:
				response.status === 401
					? "The CI relay did not accept the account credential. Check the HOBO_CI_ACCOUNT_TOKEN entry in the owner's store."
					: "The CI account credential cannot read this relay's records: it needs the policy:read scope.",
		});
	throw new CiCommandStop({
		ok: false,
		status: response.status === 404 ? "not-found" : "error",
		code: "HOBO_CI_RELAY_ERROR",
		message: `The CI relay refused the read (${response.status}): ${refusal?.error ?? "no reason given"}.`,
	});
}

export function relayReplyInvalid(origin: string): CiCommandStop {
	return new CiCommandStop({
		ok: false,
		status: "error",
		code: "HOBO_CI_RELAY_ERROR",
		message: `The CI relay at ${origin} answered with something that is not the read API's record. Check that the relay is up to date.`,
	});
}

export function noRelaySelected(extra: string): CommandResult {
	return {
		ok: false,
		status: "usage",
		code: "HOBO_CLI_USAGE",
		message: `Select your CI relay with --relay, .hobo/ci.json, HOBO_CI_RELAY_URL, or hobo ci setup${extra}.`,
	};
}

const RoutesPageJson = z.object({
	routes: z.array(z.looseObject({})),
	next: z.string().optional(),
});

export type RouteEventsRead = Readonly<{
	events: readonly RunnerRouteEvent[];
	truncated: boolean;
}>;

export async function readRouteEvents(
	context: CiCommandContext,
	target: RelayReadTarget,
	query: Readonly<{ repository: string | undefined; sinceMs: number }>,
): Promise<RouteEventsRead> {
	const events: RunnerRouteEvent[] = [];
	let cursor: string | undefined;
	for (;;) {
		const params = new URLSearchParams();
		if (query.repository) params.set("repository", query.repository);
		params.set("since", String(Math.max(0, Math.floor(query.sinceMs))));
		params.set("limit", String(RELAY_ROUTES_PAGE));
		if (cursor !== undefined) params.set("cursor", cursor);
		const body = await readRelayApi(context, target, "/routes", params, () => ({
			ok: false,
			status: "unavailable",
			code: "HOBO_CI_NOT_STORED_HERE",
			message:
				"This relay keeps no route journal, so there is no activity to show. Activity needs a relay with a journal: hobo ci serve, a box, or an up-to-date hosted relay.",
			remediation: ["See one decision without a journal with hobo ci route."],
		}));
		let page: z.infer<typeof RoutesPageJson>;
		try {
			page = RoutesPageJson.parse(JSON.parse(body));
			for (const entry of page.routes)
				events.push(parseRunnerRouteEvent(JSON.stringify(entry)));
		} catch {
			throw relayReplyInvalid(target.origin);
		}
		if (page.next === undefined) return { events, truncated: false };
		const next = Number(page.next);
		if (
			!Number.isSafeInteger(next) ||
			next + RELAY_ROUTES_PAGE > RELAY_ROUTES_MAX_DEPTH
		)
			return { events, truncated: true };
		cursor = page.next;
	}
}

export function encodeActivityCursor(cursor: ActivityCursor): string {
	return Buffer.from(`${cursor.atMs}\n${cursor.key}`, "utf8").toString(
		"base64url",
	);
}

export function decodeActivityCursor(text: string): ActivityCursor | undefined {
	const decoded = Buffer.from(text, "base64url").toString("utf8");
	const split = decoded.indexOf("\n");
	if (split <= 0) return undefined;
	const atMs = Number(decoded.slice(0, split));
	const key = decoded.slice(split + 1);
	return Number.isFinite(atMs) && key ? { atMs, key } : undefined;
}

function isOutcome(value: string): value is ActivityOutcome {
	return ACTIVITY_OUTCOMES.some((outcome) => outcome === value);
}

function when(ms: number): string {
	return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

function whereText(entry: ActivityEntry): string {
	if (entry.outcome === "waiting") return "queued on ";
	if (entry.outcome !== "routed") return "";
	return entry.mode === "relay" ? "ran on " : "routed to ";
}

export function activityLines(entry: ActivityEntry): readonly string[] {
	const where =
		entry.outcome === "routed" || entry.outcome === "waiting"
			? `${entry.runner} (${entry.step}${entry.machineId ? ` ${entry.machineId}` : ""})`
			: entry.outcome;
	return [
		`${when(entry.atMs)}  ${entry.repository} run ${entry.runId}/${entry.runAttempt} ${entry.job}  ${whereText(entry)}${where}`,
		`    ${entry.why}`,
		...(entry.leaseId === "" ? [] : [`    lease ${entry.leaseId}`]),
		...entry.passedOver.map((line) => `    passed over ${line}`),
	];
}

type RunSelection = Readonly<{ runId: number; runAttempt: number | undefined }>;

export function parseRun(text: string): RunSelection | undefined {
	const match = /^([1-9]\d{0,15})(?:\/([1-9]\d{0,3}))?$/u.exec(text.trim());
	const runId = Number(match?.[1]);
	if (!Number.isSafeInteger(runId)) return undefined;
	return {
		runId,
		runAttempt: match?.[2] === undefined ? undefined : Number(match[2]),
	};
}

const JobsPageJson = z.object({
	jobs: z.array(z.json()),
	next: z.string().optional(),
});

async function unknownWhenNotStored<T>(
	read: () => Promise<readonly T[] | ReceiptUnknown>,
	reason: string,
): Promise<readonly T[] | ReceiptUnknown> {
	try {
		return await read();
	} catch (error) {
		if (
			error instanceof CiCommandStop &&
			(error.result.code === "HOBO_CI_NOT_STORED_HERE" ||
				error.result.status === "not-found")
		)
			return { status: "unknown", reason };
		throw error;
	}
}

function notStoredHere(message: string): CommandResult {
	return {
		ok: false,
		status: "unavailable",
		code: "HOBO_CI_NOT_STORED_HERE",
		message,
	};
}

function readAttemptJobs(
	context: CiCommandContext,
	target: RelayReadTarget,
	entry: ActivityEntry,
): Promise<readonly JobFact[] | ReceiptUnknown> {
	const reason = "the relay stores no run history for this run attempt";
	return unknownWhenNotStored(async () => {
		const jobs: JobFact[] = [];
		let cursor: string | undefined;
		do {
			const params = new URLSearchParams({
				repository: entry.repository,
				limit: String(RELAY_ROUTES_PAGE),
			});
			if (cursor !== undefined) params.set("cursor", cursor);
			const body = await readRelayApi(
				context,
				target,
				`/runs/${entry.runId}/${entry.runAttempt}/jobs`,
				params,
				() => notStoredHere(reason),
			);
			try {
				const page = JobsPageJson.parse(JSON.parse(body));
				for (const job of page.jobs)
					jobs.push(
						fromJson(JobFactSchema, job, { ignoreUnknownFields: true }),
					);
				cursor = page.next;
			} catch {
				throw relayReplyInvalid(target.origin);
			}
			if (cursor !== undefined && cursor !== String(jobs.length))
				throw relayReplyInvalid(target.origin);
			if (jobs.length + RELAY_ROUTES_PAGE > RELAY_ROUTES_MAX_DEPTH && cursor)
				return {
					status: "unknown",
					reason: `the relay holds more than the ${RELAY_ROUTES_MAX_DEPTH} jobs it lets one attempt be read to`,
				};
		} while (cursor !== undefined);
		return jobs;
	}, reason);
}

function readLeases(
	context: CiCommandContext,
	target: RelayReadTarget,
): Promise<JobReceiptSources["leases"]> {
	const reason = "the relay serves no leases to read a reservation from";
	return unknownWhenNotStored(async () => {
		const body = await readRelayApi(
			context,
			target,
			"/leases",
			new URLSearchParams(),
			() => notStoredHere(reason),
		);
		try {
			return fromJsonString(SnapshotSchema, body, {
				ignoreUnknownFields: true,
			}).leases;
		} catch {
			throw relayReplyInvalid(target.origin);
		}
	}, reason);
}

async function readReceipts(
	context: CiCommandContext,
	target: RelayReadTarget,
	entries: readonly ActivityEntry[],
	journal: RouteEventsRead,
): Promise<readonly JobReceipt[]> {
	if (entries.length === 0) return [];
	const attempts = new Map<string, ReturnType<typeof readAttemptJobs>>();
	const attemptJobs = (entry: ActivityEntry) => {
		const key = `${entry.repository.toLowerCase()}#${entry.runId}#${entry.runAttempt}`;
		const read = attempts.get(key) ?? readAttemptJobs(context, target, entry);
		attempts.set(key, read);
		return read;
	};
	const [leases, jobs] = await Promise.all([
		readLeases(context, target),
		Promise.all(entries.map(attemptJobs)),
	]);
	const runId = entries[0]?.runId;
	const decisions = activityFeed(journal.events, {
		runId,
		limit: ACTIVITY_PAGE_MAX,
	});
	const oldestReadMs = Math.min(...journal.events.map((event) => event.atMs));
	const allRead = (stored: JobReceiptSources["jobs"]) =>
		decisions.next === undefined &&
		(!journal.truncated ||
			(!("status" in stored) &&
				stored.length > 0 &&
				stored.every((job) => job.queuedAtMs >= oldestReadMs)));
	return entries.map((entry, index) =>
		jobReceipt(entry, {
			attemptDecisions: allRead(jobs[index] ?? [])
				? decisions.entries
				: {
						status: "unknown",
						reason:
							"the relay's journal was read only in part, so another decision of this attempt may share the label",
					},
			jobs: jobs[index] ?? [],
			leases,
			catalog: githubRunnerCatalog,
			rate: hostedListRate,
		}),
	);
}

function minutesText(minutes: number): string {
	return `${Number(minutes.toFixed(2))} min`;
}

function dollarsText(micros: number): string {
	return `$${(micros / 1_000_000).toFixed(6).replace(/0{1,4}$/u, "")}`;
}

function distanceText(
	difference: number,
	text: (value: number) => string,
	from: string,
): string {
	return difference === 0
		? `the same as ${from}`
		: `${text(Math.abs(difference))} ${difference > 0 ? "over" : "under"} ${from}`;
}

const MATCHED_BY = {
	label: "runner label",
	lease: "lease",
	needs: "needs",
} as const;

export function receiptLines(receipt: JobReceipt): readonly string[] {
	const { run, reservation, estimate, observedUsage, reconciliation } = receipt;
	const lines = [
		run.status === "unknown"
			? `run: unknown: ${run.reason}`
			: `run: ${run.jobName} (job ${run.jobId}, matched by its ${MATCHED_BY[run.matchedBy]}) ${run.conclusion}; waited ${minutesText(run.waitMs / 60_000)}, ran ${minutesText(run.runMs / 60_000)}`,
		reservation.status === "unknown"
			? `reservation: unknown: ${reservation.reason}`
			: `reservation: ${minutesText(reservation.minutes)} (${minutesText(reservation.freeMinutes)} included) and ${dollarsText(reservation.paidMicros)} on ${reservation.provider}, lease ${reservation.leaseId} ${reservation.leaseState}; held, not a charge`,
		estimate.status === "unknown"
			? `list-price estimate: unknown: ${estimate.reason}`
			: `list-price estimate: ${dollarsText(estimate.listMicros)} for ${minutesText(estimate.minutes)} at $${estimate.usdPerMinute} a minute on ${estimate.provider}; ${estimate.status === "modeled" ? "modeled by HoBo, not a price the vendor prints" : "the vendor's list price"}`,
		observedUsage.status === "unknown"
			? `observed usage: unknown: ${observedUsage.reason}`
			: `observed usage: ${dollarsText(observedUsage.paidMicros)}, ${observedUsage.recordedMinutes === null || observedUsage.recordedFreeMinutes === null ? "minutes not recorded" : `${minutesText(observedUsage.recordedMinutes)} recorded (${minutesText(observedUsage.recordedFreeMinutes)} included)`}; ${observedUsage.status === "estimated" ? "HoBo's own estimate, not a bill" : `final from the provider, evidence ${observedUsage.evidenceRef || "not named"}`}`,
		reconciliation.status === "unknown"
			? `reconciliation: unknown: ${reconciliation.reason}`
			: `reconciliation: ${reconciliation.status === "over-reservation" ? "over" : "within"} the reservation: ${[
					distanceText(
						reconciliation.overReservationMicros,
						dollarsText,
						"the reservation",
					),
					...(reconciliation.overReservationMinutes === null
						? []
						: [
								distanceText(
									reconciliation.overReservationMinutes,
									minutesText,
									"the reservation",
								),
							]),
					reconciliation.overEstimateMicros === null
						? "no estimate to compare"
						: distanceText(
								reconciliation.overEstimateMicros,
								dollarsText,
								"the list-price estimate",
							),
				].join(", ")}`,
	];
	return lines.map((line) => `    ${line}`);
}

export const CI_ACTIVITY_OPTIONS = {
	relay: { type: "string" },
	"token-file": secretOption(),
	repo: { type: "string" },
	since: { type: "string" },
	runner: { type: "string" },
	outcome: { type: "string" },
	machine: { type: "string" },
	run: { type: "string" },
	limit: { type: "string" },
	cursor: { type: "string" },
	json: { type: "boolean" },
} as const;

function parseActivityArgs(args: readonly string[]) {
	try {
		return parseArgs({
			args: [...args],
			allowPositionals: false,
			strict: true,
			options: CI_ACTIVITY_OPTIONS,
		}).values;
	} catch (error) {
		throw ciUsage(
			error instanceof Error ? error.message : "Invalid arguments.",
			ACTIVITY_HELP,
		);
	}
}

const NO_DECISION =
	"no decision recorded: the job has no lease yet, ran outside this relay, or its entry is older than the relay keeps or was lost.";

async function activity(context: CiCommandContext): Promise<CommandResult> {
	const values = parseActivityArgs(context.args);
	const nowMs = context.now();
	const sinceMs =
		values.since === undefined
			? nowMs - ACTIVITY_DEFAULT_WINDOW_MS
			: parseSince(values.since, nowMs);
	if (sinceMs === undefined)
		throw ciUsage("--since takes 90d, 12h, 30m or a date.", ACTIVITY_HELP);
	if (values.outcome !== undefined && !isOutcome(values.outcome))
		throw ciUsage(
			`--outcome is one of ${ACTIVITY_OUTCOMES.join(", ")}.`,
			ACTIVITY_HELP,
		);
	const limit = values.limit === undefined ? undefined : Number(values.limit);
	if (
		limit !== undefined &&
		(!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
	)
		throw ciUsage("--limit is a whole number from 1 to 500.", ACTIVITY_HELP);
	const after =
		values.cursor === undefined
			? undefined
			: decodeActivityCursor(values.cursor);
	if (values.cursor !== undefined && after === undefined)
		throw ciUsage(
			"--cursor takes the next value a previous page printed.",
			ACTIVITY_HELP,
		);
	const run = values.run === undefined ? undefined : parseRun(values.run);
	if (values.run !== undefined && run === undefined)
		throw ciUsage(
			"--run takes a run id, or a run id and attempt such as 123456/2.",
			ACTIVITY_HELP,
		);
	const target = await selectRelay(context, {
		relay: values.relay,
		tokenFile:
			values["token-file"] === undefined
				? undefined
				: relayTokenSource(values["token-file"], "--token-file"),
		repo: values.repo,
	});
	if (!target) return noRelaySelected("; activity is read from its journal");
	const read = await readRouteEvents(context, target, {
		repository: values.repo,
		sinceMs:
			(run === undefined
				? sinceMs
				: Math.min(sinceMs, nowMs - ACTIVITY_DEFAULT_WINDOW_MS)) -
			REQUEST_SLACK_MS,
	});
	const page = activityFeed(read.events, {
		repository: values.repo,
		outcome:
			values.outcome !== undefined && isOutcome(values.outcome)
				? values.outcome
				: undefined,
		step: values.runner,
		machineId: values.machine,
		runId: run?.runId,
		runAttempt: run?.runAttempt,
		sinceMs,
		limit,
		after,
	});
	const next =
		page.next === undefined ? undefined : encodeActivityCursor(page.next);
	const receipts =
		run === undefined
			? undefined
			: await readReceipts(context, target, page.entries, read);
	const scope = `${run === undefined ? "" : `run ${values.run?.trim()} of `}${values.repo ?? "every connected repository"}`;
	const filtered = [
		values.runner,
		values.outcome,
		values.machine,
		values.cursor,
	].some((value) => value !== undefined);
	const lines =
		page.entries.length === 0
			? [
					run === undefined || filtered
						? `No routing decision matches since ${when(sinceMs)} in ${scope}.`
						: `${scope}: ${NO_DECISION}`,
				]
			: [
					`Routing decisions in ${scope} since ${when(sinceMs)}, newest first:`,
					...(receipts === undefined
						? page.entries.flatMap(activityLines)
						: receipts.flatMap((receipt) => [
								...activityLines(receipt.decision),
								...receiptLines(receipt),
							])),
				];
	if (run === undefined && page.entries.length === 0)
		lines.push(
			"A relay keeps decisions for a limited time: the hosted relay for 24 hours.",
		);
	if (run !== undefined && !filtered && page.entries.length > 0)
		lines.push(`A job of this run that is not listed: ${NO_DECISION}`);
	if (next !== undefined)
		lines.push(`More: hobo ci activity ... --cursor ${next}`);
	if (read.truncated)
		lines.push(
			`Only the newest ${RELAY_ROUTES_MAX_DEPTH} journal entries were read; ${run === undefined ? "narrow with --since or --repo" : "an older run is not shown, so narrow with --repo"}.`,
		);
	return {
		message: lines.join("\n"),
		data: {
			relay: target.origin,
			sinceMs,
			entries: page.entries,
			next: next ?? null,
			truncated: read.truncated,
			...(receipts === undefined ? undefined : { receipts }),
		},
	};
}

export async function stopping(
	body: () => Promise<CommandResult>,
): Promise<CommandResult> {
	try {
		return await body();
	} catch (error) {
		if (error instanceof CiCommandStop) return error.result;
		throw error;
	}
}

export const CI_ACTIVITY_COMMAND: CiCommand = {
	name: "activity",
	summary:
		"Each routing decision in the relay's journal: the runner it chose, why, and everything passed over.",
	optionsFor: () => CI_ACTIVITY_OPTIONS,
	run: (context) => stopping(() => activity(context)),
};
