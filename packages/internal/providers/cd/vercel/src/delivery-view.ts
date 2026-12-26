import { createHash } from "node:crypto";
import type { DeliveryAction } from "@hobo/cd-core/service";
import { z } from "zod";
import { escapeHtml } from "./dashboard-html.js";

const reasons = z.array(z.object({ code: z.string(), message: z.string() }));
const promotion = z.object({
	promotionId: z.string(),
	state: z.string(),
	buildId: z.string(),
	campIds: z.array(z.string()),
	requestedBy: z.string(),
	reasons,
});

export const nodeDelivery = z.object({
	holds: z.array(
		z.object({
			slot: z.string().optional(),
			buildId: z.string(),
			heldAt: z.string(),
		}),
	),
	candidates: z.array(
		z.object({
			buildId: z.string(),
			alias: z.string(),
			lineage: z.enum(["ready", "soaking", "none"]),
			remainingSoakMs: z.number(),
		}),
	),
	exemptions: z.array(
		z.object({
			buildId: z.string(),
			campId: z.string(),
			approvedBy: z.string(),
			expiresAt: z.string(),
			reason: z.string(),
		}),
	),
	approvals: z.array(promotion),
	moving: z.array(promotion),
	finished: z.array(promotion),
	verifications: z.array(
		z.object({
			verificationId: z.string(),
			campId: z.string(),
			buildId: z.string(),
			verdict: z.string(),
			rerunOf: z.string().optional(),
			requestedBy: z.string().optional(),
			requestReason: z.string().optional(),
			reasons,
		}),
	),
});

export const openProposal = z.object({
	proposalId: z.string(),
	verb: z.string(),
	subject: z.string(),
	reason: z.string(),
	proposedBy: z.string(),
	expiresAt: z.string(),
});

type NodeDelivery = z.infer<typeof nodeDelivery>;
type Promotion = z.infer<typeof promotion>;
export type Origins = Readonly<{
	sources: readonly string[];
	slots: readonly Readonly<{
		name: string;
		fromSources: readonly string[];
	}>[];
}>;
type OpenProposal = z.infer<typeof openProposal>;
type Unreasoned<T> = T extends DeliveryAction ? Omit<T, "reason"> : never;

type Button = Readonly<{
	label: string;
	name: string;
	ask: string;
	done: string;
	explains: boolean;
	action: Unreasoned<DeliveryAction>;
}>;

const text = escapeHtml;
const code = (value: string) => `<code>${text(value)}</code>`;
const phrase = (state: string) => state.toLowerCase().replaceAll("_", " ");
const keyOf = (...parts: readonly string[]) =>
	createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function moment(at: string) {
	return `<time datetime="${text(at)}">${text(at.slice(0, 16).replace("T", " "))} UTC</time>`;
}

function duration(ms: number) {
	const minutes = Math.ceil(ms / 60_000);
	const hours = Math.floor(minutes / 60);
	return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function buttonHtml({ label, name, ask, done, explains, action }: Button) {
	return `<button type="button" aria-label="${text(name)}" data-ask="${text(ask)}" data-done="${text(done)}"${explains ? " data-reason" : ""} data-action="${text(JSON.stringify(action))}">${text(label)}</button>`;
}

function item(
	title: string,
	detail: readonly string[],
	buttons: readonly Button[] = [],
) {
	const controls =
		buttons.length === 0
			? ""
			: `<div class="actions">${buttons.map(buttonHtml).join("")}</div>`;
	return `<li><div>${title}${detail
		.filter((line) => line !== "")
		.map((line) => `<p>${line}</p>`)
		.join("")}</div>${controls}</li>`;
}

function decisions(id: string, subject: string): Button[] {
	return [
		{
			label: "Approve",
			name: `Approve ${id}`,
			ask: `Approve ${subject}?`,
			done: "Approved",
			explains: false,
			action: { verb: "approve", id },
		},
		{
			label: "Reject",
			name: `Reject ${id}`,
			ask: `Reject ${subject}?`,
			done: "Rejected",
			explains: true,
			action: { verb: "reject", id },
		},
	];
}

export function proposalsHtml(
	proposals: readonly OpenProposal[],
	operator: boolean,
): string {
	if (proposals.length === 0) return "";
	return `<ul class="delivery" aria-label="Proposed actions">${proposals
		.map(({ proposalId, verb, subject, reason, proposedBy, expiresAt }) =>
			item(
				`${text(proposedBy)} proposed ${text(verb.replaceAll("-", " "))} of ${code(subject)}`,
				[
					`Reason: ${text(reason)}`,
					`${code(proposalId)} expires ${moment(expiresAt)}`,
				],
				operator
					? decisions(proposalId, `${verb.replaceAll("-", " ")} of ${subject}`)
					: [],
			),
		)
		.join("")}</ul>`;
}

export function rollbackButton(
	camp: Readonly<{ campId: string; setId?: string | undefined }>,
	delivery: NodeDelivery,
): string {
	const { campId, setId } = camp;
	return setId === undefined
		? ""
		: `<div class="actions">${buttonHtml({
				label: "Roll back",
				name: `Roll back ${campId}`,
				ask: `Roll ${campId} back to its previous release?`,
				done: "Rollback requested",
				explains: true,
				action: {
					verb: "rollback",
					campId,
					idempotencyKey: keyOf(
						"rollback",
						campId,
						setId,
						delivery.finished[0]?.promotionId ?? "",
					),
				},
			})}</div>`;
}

export function deliveryHtml(
	stage: Readonly<{
		pipeline: string;
		node: string;
		origins: Origins;
		camps: readonly Readonly<{ buildId?: string | undefined }>[];
	}>,
	delivery: NodeDelivery,
	operator: boolean,
): string {
	const { pipeline, node, origins, camps } = stage;
	const build = (buildId: string) => {
		const alias = delivery.candidates.find(
			(candidate) => candidate.buildId === buildId,
		)?.alias;
		return alias ? `${text(alias)} ${code(buildId)}` : code(buildId);
	};
	const causes = (list: Promotion["reasons"]) =>
		list.map(({ message }) => text(message)).join(" ");
	const promoted = (entry: Promotion, buttons: readonly Button[] = []) =>
		item(
			`Promotion ${code(entry.promotionId)}: ${text(phrase(entry.state))}`,
			[
				`${build(entry.buildId)} to ${text(entry.campIds.join(", "))}, requested by ${text(entry.requestedBy)}`,
				causes(entry.reasons),
			],
			buttons,
		);
	const held = delivery.holds.length > 0;
	const promote = (source: string): Button => ({
		label: `Promote from ${source}`,
		name: `Promote from ${source} to ${node}`,
		ask: held
			? `Promote the build that ${node} selects from ${source}? Promoting the automatic candidate releases the pin.`
			: `Promote the build that ${node} selects from ${source}?`,
		done: "Promotion requested",
		explains: false,
		action: {
			verb: "promote-origin",
			pipeline,
			node,
			origin: source,
			idempotencyKey: keyOf(
				"promote-origin",
				pipeline,
				node,
				source,
				...delivery.candidates.map(({ buildId }) => buildId),
				...delivery.holds.map(({ heldAt }) => heldAt),
				delivery.finished[0]?.promotionId ?? "",
			),
		},
	});
	const sources = operator ? origins.sources.map(promote) : [];
	const sourcesOf = (slot: string) =>
		origins.slots.find(({ name }) => name === slot)?.fromSources ?? [];
	const slotSources = (slot: string) =>
		operator ? sourcesOf(slot).map(promote) : [];
	const deployed = (buildId: string) =>
		camps.length > 0 && camps.every((camp) => camp.buildId === buildId);
	const underway = new Set(
		[...delivery.approvals, ...delivery.moving].map(({ buildId }) => buildId),
	);
	const current = delivery.candidates.findIndex(({ buildId }) =>
		deployed(buildId),
	);
	const newer =
		current === -1
			? delivery.candidates
			: delivery.candidates.slice(0, current);
	const repeated = new Set(
		delivery.verifications.map(({ rerunOf }) => rerunOf),
	);
	const rows = [
		...delivery.holds.map(({ slot, buildId, heldAt }) =>
			item(
				`Pinned${slot === undefined ? "" : ` in ${text(slot)}`}: automatic promotion is held at ${build(buildId)}`,
				[`Since ${moment(heldAt)}`],
				slot === undefined ? sources : slotSources(slot),
			),
		),
		...delivery.approvals.map((entry) =>
			promoted(
				entry,
				operator
					? decisions(entry.promotionId, `promotion ${entry.promotionId}`)
					: [],
			),
		),
		...delivery.moving.map((entry) =>
			promoted(
				entry,
				operator
					? [
							{
								label: "Abort",
								name: `Abort ${entry.promotionId}`,
								ask: `Stop ${entry.promotionId} and restore the Camps it changed?`,
								done: "Abort recorded",
								explains: true,
								action: { verb: "abort", id: entry.promotionId },
							},
						]
					: [],
			),
		),
		...newer
			.filter(
				({ buildId, lineage }) => lineage !== "none" && !underway.has(buildId),
			)
			.map(({ buildId, lineage, remainingSoakMs }) =>
				item(
					lineage === "soaking"
						? `Soaking: ${build(buildId)}, ${duration(remainingSoakMs)} left`
						: `Ready to promote: ${build(buildId)}`,
					[],
				),
			),
		...delivery.exemptions.map(
			({ buildId, campId, approvedBy, expiresAt, reason }) =>
				item(
					`Lineage exemption: ${build(buildId)} may skip earlier stages in ${text(campId)}`,
					[
						`Reason: ${text(reason)}`,
						`Granted by ${text(approvedBy)} until ${moment(expiresAt)}`,
					],
				),
		),
		...delivery.verifications.map((run) =>
			item(
				`Verification ${code(run.verificationId)} in ${text(run.campId)}: ${text(phrase(run.verdict))}`,
				[
					build(run.buildId),
					run.rerunOf === undefined
						? ""
						: `Repeats ${code(run.rerunOf)} for ${text(run.requestedBy ?? "")}: ${text(run.requestReason ?? "")}`,
					causes(run.reasons),
				],
				operator &&
					run.verdict !== "RUNNING" &&
					!repeated.has(run.verificationId)
					? [
							{
								label: "Retry verification",
								name: `Retry verification ${run.verificationId}`,
								ask: `Run ${run.verificationId} again?`,
								done: "Verification started",
								explains: true,
								action: {
									verb: "retry-verification",
									id: run.verificationId,
									idempotencyKey: keyOf("retry", run.verificationId),
								},
							},
						]
					: [],
			),
		),
		...delivery.finished.map((entry) => promoted(entry)),
	];
	const empty =
		rows.length === 0
			? '<p class="empty">Nothing is waiting, moving or finished here yet.</p>'
			: "";
	const pinned = new Set(
		delivery.holds.flatMap(({ slot }) =>
			slot === undefined ? origins.sources : sourcesOf(slot),
		),
	);
	const choices = operator
		? origins.sources.filter((source) => !pinned.has(source)).map(promote)
		: [];
	if (choices.length > 0) rows.unshift(item("Choose a version", [], choices));
	return rows.length === 0
		? empty
		: `${empty}<ul class="delivery" aria-label="${text(node)} delivery">${rows.join("")}</ul>`;
}
