import type { DurableEventStore, EventPosition } from "@hobo/core";
import {
	type FreightManifestRecord,
	type FreightRecord,
	FreightRecordSchema,
	type ReleaseRecord,
} from "../_generated/cd_pb.js";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import { canonicalJson } from "../freight/canonical.js";
import {
	decode,
	referencedFreightId,
	stringField,
} from "../freight/journal.js";
import { isJsonString, jsonOf } from "../freight/json.js";
import { freightIdentity } from "../freight/manifest.js";
import { refuse } from "../freight/reasons.js";
import { parseRelease, releaseId } from "../freight/release.js";
import type { Digest, Outcome } from "../ports.js";
import { parseSet } from "../sets/codec.js";

type LegacyMember = Readonly<{
	id: string;
	alias: string;
	status: "legacy-unbound" | "bound";
	yanked: boolean;
	retired: boolean;
	releaseId?: string;
	evidenceDigest?: Digest;
}>;
type CampHead = Readonly<{ campId: string; setId: string; freightId: string }>;
type HoldEvent = Readonly<{
	action: "pin" | "resume";
	slot: string;
	stream: string;
	seq: number;
}>;
type UpgradeProjection = Readonly<{
	tenant: string;
	schema: 1;
	position?: EventPosition;
	historyDigest: Digest;
	freight: readonly LegacyMember[];
	camps: readonly CampHead[];
	holds: readonly HoldEvent[];
}>;
export type UpgradeCheckpoint = UpgradeProjection & { readonly digest: Digest };
export type ReleaseUpgradeInput = Readonly<{
	tenant: string;
	store: Pick<DurableEventStore, "readAll">;
	resume?: UpgradeCheckpoint;
	checkpoint?: (snapshot: UpgradeCheckpoint) => Promise<void>;
	verifyNormalized?: (
		release: ReleaseRecord,
		key: string,
		manifest: FreightManifestRecord,
	) => Promise<boolean>;
	resolve?: (
		freight: FreightRecord,
	) => Promise<
		| Readonly<{ release: string; evidenceDigest: Digest; memberKey?: string }>
		| undefined
	>;
}>;
export type ReleaseReaderMode =
	| Readonly<{ mode: "legacy" | "shadow" }>
	| Readonly<{
			mode: "active";
			expectedDigest: Digest;
			writers: readonly Readonly<{ version: number; drained: boolean }>[];
	  }>;
const hash = (text: string) => sha256Digest(new TextEncoder().encode(text));
function compare(state: UpgradeProjection) {
	const value = jsonOf({
		schema: state.schema,
		tenant: state.tenant,
		position: state.position?.toString(),
		historyDigest: state.historyDigest,
		freight: state.freight,
		camps: state.camps,
		holds: state.holds,
	});
	if (!value) throw new Error("Invalid release projection");
	return hash(canonicalJson(value));
}
const incompatible = (message: string) =>
	refuse(
		"INCOMPATIBLE",
		message,
		"Keep legacy reads. Verify the stream version, evidence, checkpoint and writer inventory before retrying.",
	);
async function resolveMember(
	record: FreightRecord,
	{ resolve, verifyNormalized }: ReleaseUpgradeInput,
): Promise<LegacyMember> {
	const unbound: LegacyMember = {
		id: record.freightId,
		alias: record.alias,
		status: "legacy-unbound",
		retired: false,
		yanked: false,
	};
	const manifest = record.manifest;
	if (
		!resolve ||
		!manifest?.declarationHash ||
		!manifest.artifacts.length ||
		freightIdentity(manifest).freightId !== record.freightId
	)
		return unbound;
	const proof = await resolve(record);
	if (!proof || !parseDigest(proof.evidenceDigest)) return unbound;
	const parsed = parseRelease(proof.release);
	if (!parsed.ok || parsed.value.app !== manifest.bindle) return unbound;
	const members = parsed.value.members;
	if (proof.memberKey === undefined && members.length !== 1) return unbound;
	const member =
		proof.memberKey === undefined
			? members[0]
			: members.find((item) => item.key === proof.memberKey);
	if (member?.subject.case !== "content") return unbound;
	const digest = member.subject.value;
	if (manifest.artifacts.some((a) => a.name === "application.index")) {
		if (
			!verifyNormalized ||
			!(await verifyNormalized(parsed.value, member.key, manifest))
		)
			return unbound;
	} else if (!manifest.artifacts.some((a) => a.digest === digest))
		return unbound;
	return {
		...unbound,
		status: "bound",
		releaseId: releaseId(parsed.value),
		evidenceDigest: proof.evidenceDigest,
	};
}
export async function projectReleaseUpgrade(
	input: ReleaseUpgradeInput,
): Promise<Outcome<UpgradeCheckpoint>> {
	const { resume, tenant } = input;
	if (
		resume &&
		(resume.tenant !== tenant ||
			resume.schema !== 1 ||
			compare(resume) !== resume.digest)
	)
		return incompatible("Checkpoint does not belong to the active projection");
	const freight = new Map(resume?.freight.map((m) => [m.id, m]));
	const camps = new Map(resume?.camps.map((c) => [c.campId, c]));
	const holds = [...(resume?.holds ?? [])];
	let historyDigest = resume?.historyDigest ?? hash("hobo.release-upgrade.v1");
	let position = resume?.position;
	let seen = position;
	function snapshot(): UpgradeCheckpoint {
		const data: UpgradeProjection = {
			schema: 1,
			tenant,
			historyDigest,
			freight: [...freight.values()],
			camps: [...camps.values()],
			holds: [...holds],
		};
		const projected = position === undefined ? data : { ...data, position };
		return { ...projected, digest: compare(projected) };
	}
	const options =
		position === undefined ? { tenant } : { tenant, after: position };
	for await (const item of input.store.readAll(options)) {
		const { event } = item;
		if (
			event.tenant !== tenant ||
			(seen !== undefined && item.position <= seen)
		)
			return incompatible("Non-monotonic or cross-tenant history");
		seen = item.position;
		const { type, streamId, seq, v, data } = event;
		if (
			type === "telemetry.ReleaseCheckpoint" ||
			type === "telemetry.ReleaseDuplicateSuppressed"
		)
			continue;
		position = item.position;
		const scope = [
			"freight.",
			"set.",
			"env.",
			"pipeline.",
			"delta.",
			"release.",
		].some((prefix) => type.startsWith(prefix));
		if (!scope) continue;
		if (v !== 1) return incompatible("Unsupported event version");
		const action = event.meta?.promotionAction;
		const slot = event.meta?.promotionSlot;
		if (
			type === CD_EVENTS.EnvPromoteRequested &&
			(action === "pin" || action === "resume") &&
			isJsonString(slot)
		)
			holds.push({ action, slot, stream: streamId, seq });
		const value = jsonOf({ type, streamId, seq, v, data, action, slot });
		if (!value) return incompatible("Unreadable event");
		historyDigest = hash(historyDigest + canonicalJson(value));
		if (type === CD_EVENTS.FreightRecorded) {
			const record = decode(FreightRecordSchema, data);
			if (
				!record ||
				!parseDigest(record.freightId) ||
				streamId !== CD_STREAMS.freight(record.freightId) ||
				freight.has(record.freightId)
			)
				return incompatible("Invalid Freight identity");
			freight.set(record.freightId, await resolveMember(record, input));
		} else if (
			type === CD_EVENTS.FreightRetired ||
			type === CD_EVENTS.FreightYanked
		) {
			const id = referencedFreightId(data);
			const prior = id && freight.get(id);
			if (!prior || !id || streamId !== CD_STREAMS.freight(id))
				return incompatible("Missing withdrawal subject");
			freight.set(
				id,
				type === CD_EVENTS.FreightYanked
					? { ...prior, yanked: true }
					: { ...prior, retired: true },
			);
		} else if (type === CD_EVENTS.SetCreated) {
			const campId = stringField(data, "campId", "camp_id");
			if (!campId || streamId !== CD_STREAMS.campSpec(campId))
				return incompatible("Missing Set scope");
			try {
				const set = parseSet(data);
				if (set.predecessorSetId !== (camps.get(campId)?.setId ?? ""))
					return incompatible("Set predecessor has changed");
				camps.set(campId, {
					campId,
					setId: set.setId,
					freightId: set.freightId,
				});
			} catch {
				return incompatible("Unreadable active Set");
			}
		}
		if (input.checkpoint) await input.checkpoint(snapshot());
	}
	return { ok: true, value: snapshot() };
}
export function selectReleaseReader(
	state: UpgradeCheckpoint,
	request: ReleaseReaderMode,
): Outcome<Readonly<{ read: "legacy" | "release"; write: boolean }>> {
	if (request.mode !== "active")
		return { ok: true, value: { read: "legacy", write: false } };
	if (
		request.expectedDigest !== state.digest ||
		state.digest !== compare(state)
	)
		return incompatible("Projection has changed since review");
	const active = request.writers.filter((w) => !w.drained);
	if (!active.length || active.some((w) => w.version !== 2))
		return incompatible(
			"Drain all incompatible writers before enabling release events",
		);
	const eligible = new Set(
		state.freight
			.filter((m) => m.status === "bound" && !m.yanked && !m.retired)
			.map((m) => m.id),
	);
	if (
		state.camps.some((camp) => !eligible.has(camp.freightId)) ||
		state.freight.some(
			(m) => !m.retired && !m.yanked && m.status === "legacy-unbound",
		)
	)
		return incompatible(
			"Supply verified declarations for unresolved active Freight",
		);
	return { ok: true, value: { read: "release", write: true } };
}
