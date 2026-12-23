import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	CampConditionRecordSchema,
	CampConditionType,
	ConditionStatus,
	SignalSource,
} from "../_generated/cd_pb.js";
import { CD_DEFAULTS } from "../events.js";
import { createFeedJournal } from "../feed/journal.js";
import type {
	CampId,
	CampInventory,
	CdBase,
	CdContext,
	DesiredStateReader,
	ReconcilerId,
	ReconcilerTransport,
	TelemetrySink,
} from "../ports.js";
import { emitMetrics } from "../telemetry/advisory.js";

export const CONTACT_METRIC = "hobo.cd.inventory.contact_failures" as const;
const PROBE_TTL_MS = 1_000;
const STATION: CdContext["principal"] = { kind: "service", id: "cd-station" };

export type CampContact = (campId: CampId) => Promise<void>;

export function createCampContact(
	d: Pick<CdBase, "tenant" | "now"> &
		Readonly<{ inventory: CampInventory; telemetry?: TelemetrySink }>,
): CampContact {
	const reported = new Map<CampId, number>();
	return async (campId) => {
		const atMs = d.now();
		const last = reported.get(campId);
		if (last !== undefined && atMs - last < CD_DEFAULTS.leaseRenewMs) return;
		reported.set(campId, atMs);
		const failed = (code: string) => {
			reported.delete(campId);
			emitMetrics(d.telemetry, [
				{
					name: CONTACT_METRIC,
					kind: "counter",
					value: 1,
					unit: "1",
					atMs,
					attributes: { "hobo.cd.camp": campId, "hobo.cd.reason": code },
				},
			]);
		};
		try {
			const result = await d.inventory.observe(
				{
					campId,
					source: SignalSource.STATION,
					conditions: [
						create(CampConditionRecordSchema, {
							type: CampConditionType.REACHABLE,
							status: ConditionStatus.TRUE,
							source: SignalSource.STATION,
							reason: "contact",
							since: new Date(atMs).toISOString(),
						}),
					],
					claims: [],
				},
				{ tenant: d.tenant, principal: STATION, now: d.now },
			);
			if (!result.ok) failed(result.reasons[0]?.code ?? "");
		} catch {
			failed("inventory-unavailable");
		}
	};
}

export type LeaseWatch = Readonly<{
	transport(transport: ReconcilerTransport): ReconcilerTransport;
	heldElsewhere(campId: CampId): Promise<boolean>;
}>;

export function createLeaseWatch(
	d: Pick<CdBase, "store" | "tenant">,
): LeaseWatch {
	const journal = createFeedJournal(d);
	const own = new Set<CampId>();
	return {
		transport: (transport) => ({
			...transport,
			async claim(input) {
				const claimed = await transport.claim(input);
				if (claimed.ok) own.add(input.campId);
				return claimed;
			},
			async renew(lease) {
				const renewed = await transport.renew(lease);
				if (!renewed.ok) own.delete(lease.campId);
				return renewed;
			},
			async release(lease) {
				own.delete(lease.campId);
				await transport.release(lease);
			},
		}),
		async heldElsewhere(campId) {
			if (own.has(campId)) return false;
			const probe = await journal.claim({
				reconcilerId: "station:contact" as ReconcilerId,
				campId,
				holderId: randomUUID(),
				ttlMs: PROBE_TTL_MS,
			});
			if (!probe.ok) return probe.reasons[0]?.code === "lease-held";
			await journal.release(probe.value);
			return false;
		},
	};
}

export function withFirstContact(
	transport: ReconcilerTransport,
	desired: Pick<DesiredStateReader, "current">,
	contact: CampContact,
): ReconcilerTransport {
	const delivered = new Set<CampId>();
	const report = async (campId: CampId) => {
		if (delivered.has(campId)) return;
		if ((await desired.current(campId)) === undefined) await contact(campId);
		else delivered.add(campId);
	};
	return {
		...transport,
		async claim(input) {
			const claimed = await transport.claim(input);
			if (claimed.ok) report(input.campId).catch(() => undefined);
			return claimed;
		},
		async renew(lease) {
			const renewed = await transport.renew(lease);
			if (renewed.ok) report(lease.campId).catch(() => undefined);
			return renewed;
		},
	};
}
