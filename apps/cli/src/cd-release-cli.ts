import { parseRelease, releaseId } from "@hobo/cd-core/freight";
import {
	parseReleaseActionResponse,
	RELEASE_ACTION_REASONS,
	RELEASE_ROLLOUT_STATUSES,
	type ReleaseActionResponse,
	SERVICE_FAILURES,
} from "@hobo/cd-core/service";
import { type JsonValue, parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import type { TransportResponse } from "@hobo-labs/core";
import { z } from "zod";
import {
	type CdReleaseCommand,
	parseCdReleaseArguments,
	parseExpoInspection,
} from "./cd-release-command.js";
import {
	type CdReleaseClient,
	openCdReleaseSession,
} from "./cd-release-session.js";

const id = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const label = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9_+:./~-]{0,255}$/u)
	.refine(
		(value) =>
			!value.includes("://") &&
			!containsProviderCredential(value) &&
			!EMBEDDED_ACCESS_CREDENTIAL.test(value) &&
			!/^eyJ[\w-]+\./u.test(value),
	);
const count = z.number().int().nonnegative().safe();
const summary = z.object({
	app: label,
	releaseId: id,
	version: label,
	recordedAt: label.optional(),
	withdrawn: z.boolean().optional(),
});
const page = z.object({
	v: z.literal(1),
	items: z.array(summary).max(200),
	nextCursor: z
		.string()
		.max(512)
		.regex(/^[0-9]+\.sha256:[0-9a-f]{64}\.[A-Za-z0-9_-]+$/u)
		.optional(),
});
const assignment = z
	.object({
		targetId: id,
		stepId: label,
		memberKey: label,
		revision: label,
		provider: label.optional(),
		project: label.optional(),
		account: label.optional(),
		resourceId: label.optional(),
		predecessorId: label.optional(),
		stateVersion: label.optional(),
		unit: label.optional(),
		environment: label.optional(),
		operation: label.optional(),
		operationId: id.optional(),
		rolloutStatus: z.enum(RELEASE_ROLLOUT_STATUSES).optional(),
		campId: label.optional(),
		percent: count.max(100).optional(),
		dependencyIds: z.array(label).max(1024),
		recovery: label.optional(),
		assurance: label.optional(),
		evidenceRefs: z.array(id),
	})
	.refine(
		(step) =>
			!!step.operationId ||
			(step.rolloutStatus !== "PENDING" &&
				step.rolloutStatus !== "READY" &&
				step.rolloutStatus !== "HEALTH_BREACH"),
	);
const exposure = z
	.object({ unit: label, numerator: count, denominator: count.positive() })
	.refine((x) => x.numerator <= x.denominator);
const detail = summary.extend({
	identity: z.json().optional(),
	legacy: z.array(id).optional(),
	at: label.optional(),
	installations: z
		.array(
			z.object({
				metric: label,
				unit: label,
				numerator: count,
				denominator: count.positive(),
				source: label,
				observedAt: label,
			}),
		)
		.optional(),
	v: z.literal(1),
	planId: id.optional(),
	operationId: id.optional(),
	generation: count.optional(),
	expiresAt: count.optional(),
	assurance: z
		.enum(["identical-bytes", "provider-revision", "unknown"])
		.optional(),
	health: label.optional(),
	pendingApprovals: count.optional(),
	reasons: z.array(label).optional(),
	nextActions: z.array(label).optional(),
	desired: z.array(assignment).max(1024).optional(),
	observed: z
		.object({
			targetId: id,
			revision: label.optional(),
			currentVersion: label.optional(),
			previousVersion: label.optional(),
			observedAt: count,
			exposure: exposure.optional(),
		})
		.optional(),
	bindings: z
		.array(z.object({ key: label, freightId: id, evidenceRefs: z.array(id) }))
		.optional(),
	timeline: z
		.array(
			z.object({
				position: label,
				at: label,
				type: label,
				releaseId: id,
				planId: id.optional(),
				operationId: id.optional(),
			}),
		)
		.max(200)
		.optional(),
	state: z.enum(["running", "uncertain", "accepted", "cancelled"]).optional(),
	stateVersion: count.optional(),
	action: label.optional(),
	stepId: label.optional(),
	targetId: id.optional(),
	evidenceDigest: id.optional(),
});

function result(exitCode: number, text: string, json?: string) {
	const output = `${json ?? text}\n`;
	return exitCode !== 0 && !json
		? { exitCode, stdout: "", stderr: output }
		: { exitCode, stdout: output, stderr: "" };
}

function actionResult(action: ReleaseActionResponse, json: boolean) {
	const exit =
		action.decision === "uncertain" ? 3 : action.decision === "denied" ? 1 : 0;
	const lines = [action.reason, action.remediation];
	if (action.operationId && action.decision === "accepted")
		lines.push(
			"Accepted for processing. Verify the observed revision and health.",
		);
	if (action.operationId)
		lines.push(`hobo cd operations show ${action.operationId}`);
	if (action.evidenceRefs.length) lines.push(...action.evidenceRefs);
	return result(
		exit,
		lines.join("\n"),
		json ? JSON.stringify(action) : undefined,
	);
}
function failure(
	reason:
		| "INVALID_REQUEST"
		| "UNAVAILABLE"
		| "UNAUTHENTICATED"
		| "UNKNOWN_OUTCOME",
	json: boolean,
) {
	return actionResult(
		{
			v: 1,
			reason,
			decision: reason === "UNKNOWN_OUTCOME" ? "uncertain" : "denied",
			observedAt: Date.now(),
			remediation: RELEASE_ACTION_REASONS[reason][1],
			evidenceRefs: [],
		},
		json,
	);
}
const readEnvelope = z.discriminatedUnion("ok", [
	z.object({ ok: z.literal(true), value: z.json() }),
	z.object({
		ok: z.literal(false),
		reasons: z
			.array(
				z.object({
					code: z.enum([
						"unauthenticated",
						"not-found",
						"route-unknown",
						"method-not-allowed",
						"query-invalid",
						"view-failed",
						"store-unavailable",
					]),
				}),
			)
			.min(1),
	}),
]);
function readResult(
	path: string,
	body: JsonValue,
	status: number,
	json: boolean,
) {
	const raw = readEnvelope.parse(body);
	if (!raw.ok) {
		const reason = raw.reasons[0]?.code;
		if (!reason || SERVICE_FAILURES[reason].status !== status)
			return failure("UNAVAILABLE", json);
		const remediation = SERVICE_FAILURES[reason].remediation;
		return result(
			1,
			`${reason}\n${remediation}`,
			json
				? JSON.stringify({
						ok: false,
						reasons: [{ code: reason, remediation }],
					})
				: undefined,
		);
	}
	if (status !== 200) return failure("UNAVAILABLE", json);
	const url = new URL(path, "https://cd.invalid");
	if (url.pathname === "/v1/cd/releases") {
		const value = page.parse(raw.value);
		const app = url.searchParams.get("app");
		if (
			(app && value.items.some((item) => item.app !== app)) ||
			value.items.length > Number(url.searchParams.get("limit") ?? 50)
		)
			return failure("UNAVAILABLE", json);
		const lines = value.items.map(
			(item) =>
				`${item.app} ${item.version} ${item.releaseId}${item.withdrawn ? " withdrawn" : ""}`,
		);
		if (value.nextCursor) lines.push(`Next cursor ${value.nextCursor}`);
		return result(
			0,
			lines.join("\n") || "No visible releases.",
			json ? JSON.stringify({ ok: true, value }) : undefined,
		);
	}
	const value = detail.parse(raw.value);
	if (value.identity !== undefined) {
		const parsed = parseRelease(JSON.stringify(value.identity));
		if (
			!parsed.ok ||
			parsed.value.app !== value.app ||
			parsed.value.version !== value.version ||
			releaseId(parsed.value) !== value.releaseId
		)
			return failure("UNAVAILABLE", json);
	}
	const [, , , group, requested] = path.split("/");
	if (
		group === "plans"
			? value.planId !== requested || value.generation === undefined
			: group === "operations"
				? value.operationId !== requested ||
					!value.state ||
					value.stateVersion === undefined
				: value.releaseId !== requested
	)
		return failure("UNAVAILABLE", json);
	const lines = [`${value.app} ${value.version} ${value.releaseId}`];
	if (value.planId)
		lines.push(
			`Plan ${value.planId}${value.generation === undefined ? "" : ` generation ${value.generation}`}`,
		);
	if (value.operationId)
		lines.push(`Operation ${value.operationId} ${value.state}`);
	if (value.pendingApprovals)
		lines.push(`Pending approvals ${value.pendingApprovals}`);
	for (const target of value.desired ?? []) {
		const step = target.rolloutStatus
			? ` step ${target.stepId} ${target.rolloutStatus}`
			: "";
		const link = target.operationId ? ` operation ${target.operationId}` : "";
		lines.push(
			`Target ${target.targetId} ${target.memberKey} ${target.revision}${step}${link}`,
		);
	}
	if (value.observed)
		lines.push(
			`Observed ${value.observed.revision ?? "unknown"} ${value.health ?? "unknown"}`,
		);
	if (value.observed?.exposure) {
		const x = value.observed.exposure;
		lines.push(`Exposure ${x.numerator}/${x.denominator} ${x.unit}`);
	}
	for (const x of value.installations ?? [])
		lines.push(
			`${x.metric} ${x.numerator}/${x.denominator} ${x.unit} ${x.observedAt}`,
		);
	if (value.reasons?.length) lines.push(...value.reasons);
	if (value.nextActions?.length)
		lines.push(`Next actions ${value.nextActions.join(", ")}`);
	const blocked =
		value.desired?.some((step) =>
			["POLICY", "PAUSED", "HEALTH_BREACH", "DEPENDENCY", "REVOKED"].includes(
				step.rolloutStatus ?? "",
			),
		) ||
		value.withdrawn ||
		value.state === "cancelled" ||
		value.pendingApprovals ||
		value.reasons?.length ||
		["blocked", "unhealthy", "failed"].includes(value.health ?? "");
	const exit =
		value.state === "uncertain" ||
		value.state === "running" ||
		value.desired?.some(
			(step) =>
				step.rolloutStatus === "UNKNOWN_OUTCOME" ||
				(!blocked && step.rolloutStatus === "PENDING"),
		) ||
		(!blocked &&
			value.state === "accepted" &&
			(!value.observed?.revision ||
				value.health !== "healthy" ||
				!value.desired?.some(
					(target) =>
						target.targetId === value.observed?.targetId &&
						target.revision === value.observed.revision,
				)))
			? 3
			: blocked
				? 1
				: 0;
	return result(
		exit,
		lines.join("\n"),
		json ? JSON.stringify({ ok: true, value }) : undefined,
	);
}
function render(
	command: Extract<CdReleaseCommand, { kind: "read" | "action" }>,
	response: TransportResponse,
) {
	const { json } = command;
	if (
		!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(
			response.headers["content-type"] ?? "",
		)
	)
		throw new Error("Invalid release response.");
	const body = parseBudgetPolicyDocumentJson(response.body);
	if (command.kind === "read")
		return readResult(command.path, body, response.status, json);
	const action = parseReleaseActionResponse(body);
	if (
		!action ||
		RELEASE_ACTION_REASONS[action.reason][0] !== response.status ||
		(action.app &&
			(action.app !== command.request.app ||
				action.subjectId !== command.request.subjectId)) ||
		(action.decision === "accepted" &&
			command.request.verb === "inspect-source") ||
		(action.decision === "inspected" &&
			command.request.verb !== "inspect-source")
	)
		throw new Error("Mismatched release receipt.");
	return actionResult(action, json);
}
export async function runCdReleaseCommand(
	argv: readonly string[],
	client: CdReleaseClient,
) {
	if (argv[0] === "inspect-expo" && argv[1] !== "--help") {
		const command = parseExpoInspection(argv.slice(1));
		if (!command)
			return failure(
				"INVALID_REQUEST",
				argv.includes("--json") || argv.includes("json"),
			);
		const { inspectExpoSnapshot } = await import("./cd-expo-snapshot.js");
		const response = await inspectExpoSnapshot(command, client);
		const text = response.ok
			? [
					`Signed snapshot captured at ${new Date(response.observedAt).toISOString()}`,
					`Channel ${response.channel} revision ${response.revision}`,
					`Group ${response.group}`,
					`iOS ${response.ios} Android ${response.android}`,
					"UNSUPPORTED for promotion. Live channel and eligible heads cannot be pinned.",
				].join("\n")
			: response.reason;
		return result(
			response.ok ? 0 : 1,
			text,
			command.json ? JSON.stringify(response) : undefined,
		);
	}
	const command = parseCdReleaseArguments(argv);
	if (!command || command.kind === "invalid")
		return failure("INVALID_REQUEST", command?.json ?? false);
	if (command.kind === "help") return result(0, command.text);
	const send = await openCdReleaseSession(client).catch(() => undefined);
	if (!send) return failure("UNAUTHENTICATED", command.json);
	try {
		return render(command, await send(command));
	} catch {
		return failure(
			command.kind === "action" && command.request.verb !== "inspect-source"
				? "UNKNOWN_OUTCOME"
				: "UNAVAILABLE",
			command.json,
		);
	}
}
