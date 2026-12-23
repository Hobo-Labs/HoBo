import { create } from "@bufbuild/protobuf";
import {
	CampConditionRecordSchema,
	CampConditionType,
	ConditionStatus,
	SignalSource,
} from "../_generated/cd_pb.js";
import { CD_DEFAULTS } from "../events.js";
import type {
	CampId,
	CampInventory,
	CdBase,
	CdContext,
	ReconcilerTransport,
	TelemetrySink,
} from "../ports.js";
import { emitMetrics } from "../telemetry/advisory.js";

export const LEASE_CONTACT_METRIC =
	"hobo.cd.inventory.contact_failures" as const;
const STATION: CdContext["principal"] = { kind: "service", id: "cd-station" };

export type LeaseContact = (campId: CampId) => Promise<void>;

export function createLeaseContact(
	d: Pick<CdBase, "tenant" | "now"> &
		Readonly<{ inventory: CampInventory; telemetry?: TelemetrySink }>,
): LeaseContact {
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
					name: LEASE_CONTACT_METRIC,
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

export function withLeaseContact(
	transport: ReconcilerTransport,
	contact: LeaseContact,
): ReconcilerTransport {
	return {
		...transport,
		async claim(input) {
			const claimed = await transport.claim(input);
			if (claimed.ok) await contact(input.campId);
			return claimed;
		},
		async renew(lease) {
			const renewed = await transport.renew(lease);
			if (renewed.ok) await contact(lease.campId);
			return renewed;
		},
	};
}
