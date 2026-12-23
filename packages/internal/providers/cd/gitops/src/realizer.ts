import { create } from "@bufbuild/protobuf";
import {
	type CampId,
	type CdContext,
	type RealizeInput,
	type Realizer,
	type ReasonRecord,
	type ReconcileObservationRecord,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	type ResourceObservation,
	ResourceObservationSchema,
} from "@hobo/cd-core";
import { GitopsError } from "./errors.js";
import { type GitopsPublisher, reason } from "./publisher.js";

export type PublisherRealizerOptions = Readonly<{
	publisherFor(campId: CampId): GitopsPublisher | undefined;
}>;

type Publication = Readonly<{ revision: string; landed?: boolean }>;
type Seen = Readonly<{
	setId: string;
	at: Publication;
	resources: readonly ResourceObservation[];
}>;

const RETRIED = new Set<string>([
	"gitops-credential-unavailable",
	"gitops-host-unavailable",
	"gitops-host-conflict",
]);

function observation(
	input: RealizeInput,
	ctx: CdContext,
	reasons: readonly ReasonRecord[],
	resources: readonly ResourceObservation[] = [],
): ReconcileObservationRecord {
	return create(ReconcileObservationRecordSchema, {
		campId: input.desired.campId,
		setId: input.desired.setId,
		status: reasons.every(({ code }) => RETRIED.has(code))
			? ReconcileStatus.CONVERGING
			: ReconcileStatus.BLOCKED,
		observedAt: new Date(ctx.now()).toISOString(),
		reasons: [...reasons],
		resources: [...resources],
	});
}

function unknown(input: RealizeInput): ReasonRecord {
	return reason(
		new GitopsError(
			"gitops-publisher-unknown",
			`no publisher for Camp ${input.campId}`,
		),
		input.campId,
	);
}

function notPublished(input: RealizeInput): ReasonRecord {
	return reason(
		new GitopsError(
			"gitops-set-not-published",
			`the branch does not hold Set ${input.desired.setId}`,
		),
		input.desired.campId,
	);
}

export function createPublisherRealizer(
	options: PublisherRealizerOptions,
): Realizer {
	const seen = new Map<CampId, Seen>();
	const setOf = (input: RealizeInput) => ({
		set: input.desired,
		resolved: input.resolved,
		signal: input.signal,
	});
	const refused = (
		input: RealizeInput,
		ctx: CdContext,
		reasons: readonly ReasonRecord[],
	) => observation(input, ctx, reasons, seen.get(input.campId)?.resources);
	const observeAt = async (
		publisher: GitopsPublisher,
		input: RealizeInput,
		at: Publication,
		ctx: CdContext,
		readOnly: boolean,
	) => {
		const observed = await publisher.observe(
			{ ...at, set: input.desired, signal: input.signal, readOnly },
			ctx,
		);
		seen.set(input.campId, {
			setId: input.desired.setId,
			at,
			resources: observed.resources,
		});
		return observed;
	};

	return Object.freeze({
		async converge(input: RealizeInput, ctx: CdContext) {
			const publisher = options.publisherFor(input.campId);
			if (!publisher) return observation(input, ctx, [unknown(input)]);
			const result = await publisher.publish(setOf(input), ctx);
			return result.ok
				? observeAt(publisher, input, result.value, ctx, false)
				: refused(input, ctx, result.reasons);
		},
		async observe(input: RealizeInput, ctx: CdContext) {
			const publisher = options.publisherFor(input.campId);
			if (!publisher) return observation(input, ctx, [unknown(input)]);
			const last = seen.get(input.campId);
			const known = last?.setId === input.desired.setId ? last.at : undefined;
			const current = known
				? await observeAt(publisher, input, known, ctx, true)
				: undefined;
			if (current && current.status !== ReconcileStatus.CONVERGING)
				return current;
			const located = await publisher.published(setOf(input), ctx);
			if (!located.ok) return refused(input, ctx, located.reasons);
			const { revision, landed = false } = located.value;
			if (revision === undefined)
				return create(ReconcileObservationRecordSchema, {
					campId: input.desired.campId,
					setId: input.desired.setId,
					status: current
						? ReconcileStatus.DRIFTED
						: ReconcileStatus.CONVERGING,
					observedAt: new Date(ctx.now()).toISOString(),
					reasons: [notPublished(input)],
					resources: (current?.resources ?? []).map((resource) =>
						create(ResourceObservationSchema, {
							...resource,
							driftKind: "modified",
						}),
					),
				});
			return current &&
				revision === known?.revision &&
				landed === (known.landed ?? false)
				? current
				: observeAt(publisher, input, { revision, landed }, ctx, true);
		},
	});
}
