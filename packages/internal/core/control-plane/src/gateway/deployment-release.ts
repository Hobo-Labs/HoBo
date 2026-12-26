import { canonicalManifestHash, type HoboManifest } from "@hobo/bindles";
import {
	type EventEnvelope,
	type EventInput,
	type EventStore,
	isEventStoreOptimisticConflict,
	type PrincipalRef,
} from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import {
	evaluateDeploymentRelease,
	type ParsedDeploymentRelease,
	type ParsedReleaseStop,
	parseDeploymentRelease,
	parseReleaseDeclaration,
	parseReleaseStop,
	type ReleaseDeclaration,
	type ReleaseRefusal,
	type ReleaseRequest,
	type ReleaseStop,
	type ReleaseVerdict,
} from "@hobo/policy/deployment-release";
import {
	parseReleaseAdmitted,
	parseReleaseSubject,
} from "../_generated/cue/deployment_release/parse.js";
import type {
	ReleaseAdmitted,
	ReleaseSubject,
} from "../_generated/cue/deployment_release/types.js";
import { CLOUD_EVENTS } from "../events.js";
import {
	DeploymentHistoryScopeError,
	readDeploymentHistory,
} from "../orchestrator/history-scope.js";
import type { PlanRejection } from "../planner/plan.js";
import { collectStream } from "../store/index.js";
import { deploymentOccupancy, vacatedAt } from "./deployment-quota.js";

const RELEASE_STREAM = "deployment-releases";
const RELEASE_TENANT = "hobo-dev";
const RELEASE_ACTOR: PrincipalRef = { kind: "service", id: "hobo:release" };
const APPEND_ATTEMPTS = 5;

type ReleaseStore = Pick<EventStore, "read" | "append">;
type DeploymentRef = Omit<ReleaseSubject, "application">;

interface RecordedAdmission extends ReleaseAdmitted {
	readonly seq: number;
	readonly bundles: ReadonlySet<string>;
}

interface ReleaseEntry {
	readonly record?: ParsedDeploymentRelease;
	readonly stop?: ParsedReleaseStop;
	readonly admissions: ReadonlyMap<string, RecordedAdmission>;
}

type ReleaseEntries = ReadonlyMap<string, ReleaseEntry>;

export interface ReleaseStatus {
	readonly application: string;
	readonly record: ParsedDeploymentRelease | undefined;
	readonly stop: ParsedReleaseStop | undefined;
	readonly activeInstalls: number;
	readonly verdict: ReleaseVerdict;
}

export class ReleaseVersionError extends Error {
	readonly code = "release.version-superseded";
	constructor(application: string, current: number) {
		super(
			`${application} already reached release version ${current}; publish a later version`,
		);
		this.name = "ReleaseVersionError";
	}
}

const UNRECORDED: ReleaseEntry = { admissions: new Map() };

function subjectKey({ tenant, deploymentId }: DeploymentRef): string {
	return JSON.stringify([tenant, deploymentId]);
}

function foldReleases(history: readonly EventEnvelope[]): ReleaseEntries {
	const entries = new Map<string, ReleaseEntry>();
	const amend = (
		application: string,
		change: (entry: ReleaseEntry) => Partial<ReleaseEntry>,
	) => {
		const entry = entries.get(application) ?? UNRECORDED;
		entries.set(application, { ...entry, ...change(entry) });
	};
	for (const { type, data, seq } of history)
		switch (type) {
			case CLOUD_EVENTS.ReleasePublished: {
				const record = parseDeploymentRelease(data);
				amend(record.application, () => ({ record }));
				break;
			}
			case CLOUD_EVENTS.ReleaseStopped: {
				const stop = parseReleaseStop(data);
				amend(stop.application, () => ({ stop }));
				break;
			}
			case CLOUD_EVENTS.ReleaseDeploymentAdmitted: {
				const admission = parseReleaseAdmitted(data);
				amend(admission.application, ({ admissions }) => {
					const key = subjectKey(admission);
					const earlier = admissions.get(key);
					const bundles = new Set(
						earlier?.vacatedAt === admission.vacatedAt ? earlier?.bundles : [],
					).add(admission.bundle);
					return {
						admissions: new Map(admissions).set(key, {
							...admission,
							seq,
							bundles,
						}),
					};
				});
				break;
			}
			case CLOUD_EVENTS.ReleaseDeploymentVacated: {
				const subject = parseReleaseSubject(data);
				amend(subject.application, ({ admissions }) => {
					const kept = new Map(admissions);
					kept.delete(subjectKey(subject));
					return { admissions: kept };
				});
				break;
			}
		}
	return entries;
}

async function appendRelease(
	store: ReleaseStore,
	actor: PrincipalRef,
	decide: (entries: ReleaseEntries) => Promise<readonly EventInput[]>,
	attempts = APPEND_ATTEMPTS,
): Promise<readonly EventEnvelope[]> {
	const history = await collectStream(store, RELEASE_STREAM);
	const facts = await decide(foldReleases(history));
	if (facts.length === 0) return [];
	try {
		const { appended } = await store.append(RELEASE_STREAM, [...facts], {
			expectedSeq: history.at(-1)?.seq ?? 0,
			actor,
			tenant: RELEASE_TENANT,
		});
		return appended;
	} catch (error) {
		if (
			!(error instanceof Error && isEventStoreOptimisticConflict(error)) ||
			attempts <= 1
		)
			throw error;
		return appendRelease(store, actor, decide, attempts - 1);
	}
}

async function isOpen(
	store: Pick<EventStore, "read">,
	{ deploymentId, tenant, vacatedAt: admittedAt }: ReleaseAdmitted,
): Promise<boolean> {
	try {
		const history = await readDeploymentHistory(store, deploymentId, tenant);
		return vacatedAt(deploymentOccupancy(history)) === admittedAt;
	} catch (error) {
		if (error instanceof DeploymentHistoryScopeError) return false;
		throw error;
	}
}

async function activeInstalls(
	store: Pick<EventStore, "read">,
	admissions: ReleaseEntry["admissions"],
	except?: DeploymentRef,
): Promise<number> {
	const own = except && subjectKey(except);
	const open = await Promise.all(
		[...admissions].map(
			async ([key, admission]) =>
				key !== own && (await isOpen(store, admission)),
		),
	);
	return open.filter(Boolean).length;
}

export async function publishRelease(
	store: ReleaseStore,
	record: ParsedDeploymentRelease,
	actor: PrincipalRef,
): Promise<void> {
	await appendRelease(store, actor, async (entries) => {
		const entry = entries.get(record.application);
		const current = Math.max(
			entry?.record?.version ?? 0,
			entry?.stop?.version ?? 0,
		);
		if (record.version <= current)
			throw new ReleaseVersionError(record.application, current);
		return [{ type: CLOUD_EVENTS.ReleasePublished, data: { ...record } }];
	});
}

export async function stopRelease(
	store: ReleaseStore,
	stop: Omit<ReleaseStop, "version">,
	actor: PrincipalRef,
): Promise<void> {
	await appendRelease(store, actor, async (entries) => {
		const version = entries.get(stop.application)?.record?.version ?? 0;
		return [
			{
				type: CLOUD_EVENTS.ReleaseStopped,
				data: { ...parseReleaseStop({ ...stop, version }) },
			},
		];
	});
}

export async function releasedApplicationNames(
	store: Pick<EventStore, "read">,
): Promise<string[]> {
	return [...foldReleases(await collectStream(store, RELEASE_STREAM)).keys()];
}

export async function releaseStatuses(
	store: Pick<EventStore, "read">,
	nowMs: number,
): Promise<ReleaseStatus[]> {
	return Promise.all(
		[...foldReleases(await collectStream(store, RELEASE_STREAM))].map(
			async ([application, { record, stop, admissions }]) => {
				const active = await activeInstalls(store, admissions);
				return {
					application,
					record,
					stop,
					activeInstalls: active,
					verdict: evaluateDeploymentRelease({
						record,
						stop,
						activeInstalls: active,
						nowMs,
					}),
				};
			},
		),
	);
}

function repositoryOf(image: string): string {
	return image
		.replace(/@.*$/u, "")
		.replace(/:[^/:]*$/u, "")
		.toLowerCase()
		.replace(/^(?:oci|docker):\/\//u, "")
		.replace(/^(?:(?:index|registry-1)\.)?docker\.io\//u, "")
		.replace(/^library\//u, "");
}

interface ReleaseClaims {
	readonly declarations: readonly ReleaseDeclaration[];
	readonly images: readonly string[];
}

function claimsOf({ value }: HoboManifest): ReleaseClaims {
	const resources = Object.values(value.resources);
	return {
		declarations: resources.flatMap(({ annotations }) =>
			annotations?.release === undefined
				? []
				: [parseReleaseDeclaration(annotations.release)],
		),
		images: resources
			.flatMap(({ image, annotations }) => [
				image,
				isJsonObject(annotations?.dependency)
					? annotations.dependency.image
					: undefined,
			])
			.filter(isJsonString),
	};
}

function releasedApplications(
	entries: ReleaseEntries,
	{ declarations, images }: ReleaseClaims,
): string[] {
	const repositories = new Set(images.map(repositoryOf));
	const matched = [...entries].flatMap(([application, { record }]) =>
		record?.images.some((image) => repositories.has(repositoryOf(image)))
			? [application]
			: [],
	);
	return [
		...new Set([
			...declarations.map(({ application }) => application),
			...matched,
		]),
	];
}

export interface ReleaseAdmissionRequest extends DeploymentRef {
	readonly bindle: HoboManifest;
	readonly history: readonly EventEnvelope[];
	readonly serving?: boolean;
	readonly replan?: boolean;
	readonly nowMs: number;
	providers(): Promise<readonly string[]>;
}

export interface ReleaseAdmission {
	readonly refusals: readonly ReleaseRefusal[];
	withdraw(canVacate?: () => Promise<boolean>): Promise<void>;
}

interface ReleaseJudgement {
	readonly refusals: readonly ReleaseRefusal[];
	readonly withdrawable: ReadonlySet<string>;
	readonly facts: readonly EventInput[];
}

async function judgeRelease(
	store: Pick<EventStore, "read">,
	entries: ReleaseEntries,
	request: ReleaseAdmissionRequest,
): Promise<ReleaseJudgement> {
	const { bindle, tenant, deploymentId, nowMs } = request;
	const claims = claimsOf(bindle);
	const bundle = canonicalManifestHash(bindle);
	const occupancy = deploymentOccupancy(request.history);
	const vacated = vacatedAt(occupancy);
	const serving = request.serving ?? occupancy.planned;
	let refusals: readonly ReleaseRefusal[] = [];
	const facts: EventInput[] = [];
	const withdrawable = new Set<string>();
	for (const application of releasedApplications(entries, claims)) {
		const { record, stop, admissions } = entries.get(application) ?? UNRECORDED;
		const admitted = admissions.get(subjectKey(request));
		if (
			serving &&
			!request.replan &&
			admitted?.vacatedAt === vacated &&
			admitted.bundles.has(bundle)
		)
			continue;
		const signIns = new Set(
			claims.declarations
				.filter((declaration) => declaration.application === application)
				.map(({ modelSignIn }) => modelSignIn),
		);
		const asked: ReleaseRequest = {
			bundle,
			pinned: claims.images.every((image) => image.includes("@sha256:")),
			tenant,
			providers: record?.target ? await request.providers() : [],
			modelSignIn: signIns.size === 1 ? [...signIns][0] : undefined,
		};
		const verdict = evaluateDeploymentRelease(
			{
				record,
				stop,
				activeInstalls: await activeInstalls(store, admissions, request),
				nowMs,
			},
			asked,
		);
		if (!verdict.admitted) refusals = [...refusals, ...verdict.refusals];
		else if (record) {
			if (!serving || admitted?.vacatedAt !== vacated)
				withdrawable.add(application);
			facts.push({
				type: CLOUD_EVENTS.ReleaseDeploymentAdmitted,
				data: {
					...parseReleaseAdmitted({
						application,
						deploymentId,
						tenant,
						bundle,
						version: record.version,
						vacatedAt: vacated,
					}),
				},
			});
		}
	}
	return { refusals, withdrawable, facts: refusals.length > 0 ? [] : facts };
}

function claimsNothing(bindle: HoboManifest): boolean {
	const { declarations, images } = claimsOf(bindle);
	return declarations.length === 0 && images.length === 0;
}

export async function releaseRefusals(
	store: Pick<EventStore, "read">,
	request: ReleaseAdmissionRequest,
): Promise<readonly ReleaseRefusal[]> {
	if (claimsNothing(request.bindle)) return [];
	const entries = foldReleases(await collectStream(store, RELEASE_STREAM));
	return (await judgeRelease(store, entries, request)).refusals;
}

async function vacateAdmissions(
	store: ReleaseStore,
	{ deploymentId, tenant }: DeploymentRef,
	captured: ReadonlyMap<string, number>,
	canVacate?: () => Promise<boolean>,
): Promise<void> {
	if (captured.size === 0) return;
	const key = subjectKey({ deploymentId, tenant });
	await appendRelease(store, RELEASE_ACTOR, async (entries) => {
		const facts: EventInput[] = [];
		for (const [application, seq] of captured) {
			if (entries.get(application)?.admissions.get(key)?.seq !== seq) continue;
			facts.push({
				type: CLOUD_EVENTS.ReleaseDeploymentVacated,
				data: { application, deploymentId, tenant },
			});
		}
		if (facts.length && canVacate && !(await canVacate())) return [];
		return facts;
	});
}

export async function admitRelease(
	store: ReleaseStore,
	request: ReleaseAdmissionRequest,
): Promise<ReleaseAdmission> {
	if (claimsNothing(request.bindle))
		return { refusals: [], withdraw: async () => {} };
	let judged: ReleaseJudgement = {
		refusals: [],
		withdrawable: new Set(),
		facts: [],
	};
	const written = await appendRelease(store, RELEASE_ACTOR, async (entries) => {
		judged = await judgeRelease(store, entries, request);
		return judged.facts;
	});
	const captured = new Map<string, number>();
	for (const { data, seq } of written) {
		const { application } = parseReleaseAdmitted(data);
		if (judged.withdrawable.has(application)) captured.set(application, seq);
	}
	return {
		refusals: judged.refusals,
		withdraw: (canVacate) =>
			vacateAdmissions(store, request, captured, canVacate),
	};
}

export async function captureReleaseVacancy(
	store: ReleaseStore,
	{ deploymentId, tenant }: DeploymentRef,
): Promise<(canVacate?: () => Promise<boolean>) => Promise<void>> {
	const key = subjectKey({ deploymentId, tenant });
	const captured = new Map<string, number>();
	const entries = foldReleases(await collectStream(store, RELEASE_STREAM));
	for (const [application, { admissions }] of entries) {
		const admission = admissions.get(key);
		if (admission) captured.set(application, admission.seq);
	}
	return (canVacate) =>
		vacateAdmissions(store, { deploymentId, tenant }, captured, canVacate);
}

export async function vacateRelease(
	store: ReleaseStore,
	request: DeploymentRef,
): Promise<void> {
	const vacate = await captureReleaseVacancy(store, request);
	await vacate();
}

export function releaseRejection(
	deploymentId: string,
	refusals: readonly ReleaseRefusal[],
): Pick<PlanRejection, "reason" | "remediations"> {
	return {
		reason: refusals.map(({ message }) => message).join(" "),
		remediations: refusals.map(({ code, message }) => ({
			resource: deploymentId,
			code: `release.${code}`,
			requiredPort: "*",
			requiredFeatures: [],
			missing: [],
			remediation: message,
		})),
	};
}
