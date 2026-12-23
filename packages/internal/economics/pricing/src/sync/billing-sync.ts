import { create } from "@bufbuild/protobuf";
import { cloneAsJson } from "@hobo/core/json";
import type {
	ApprovedQuote,
	FocusBillingRow,
	Pause,
	Window,
} from "../_generated/cue/billing_record/types.js";
import {
	type ActualCharge,
	type ReconciliationRecorded,
	ReconciliationRecordedSchema,
} from "../_generated/pricing_pb.js";
import {
	type BillingComparisonResult,
	compareBilling,
	DuplicateChargeError,
	type WindowComparison,
} from "../billing-comparison.js";
import { type JsonValue, stableHash } from "../json.js";
import { type FocusImportRejection, importFocusRow } from "./focus-import.js";
import type {
	ProviderBillingPort,
	SyntheticProviderCredentials,
} from "./provider-port.js";

export type BillingSyncRejectionCode =
	| FocusImportRejection["code"]
	| "DUPLICATE_PROVIDER_CHARGE";

export type BillingSyncRejection = Readonly<{
	code: BillingSyncRejectionCode;
	message: string;
}>;

export type BillingSyncSnapshot = Readonly<{
	schema: "hobo.pricing.billing-sync.snapshot/v1";
	syncAt: string;
	snapshotHash: string;
	completeness: "complete" | "partial";
	period: Window;
	imported: readonly ActualCharge[];
	suppressedChargeIds: readonly string[];
	windows: readonly WindowComparison[];
	reconciliationHash: string;
	eventId: string;
	reservationId: string;
}>;

export type BillingSyncSuccess = Readonly<{
	snapshot: BillingSyncSnapshot;
	reconciliation: ReconciliationRecorded;
}>;

export type BillingSyncResult = BillingSyncSuccess | BillingSyncRejection;

export type BillingSyncInput = Readonly<{
	syncAt: string;
	periodStart: string;
	periodEnd: string;
	reservationId: string;
	eventId: string;
	quote: ApprovedQuote;
	pauses?: readonly Pause[];
	port: ProviderBillingPort;
	credentials: SyntheticProviderCredentials;
	knownActualIds?: ReadonlySet<string>;
	allowPartialSnapshot?: boolean;
	varianceThresholdBps?: number;
}>;

function reject(
	code: BillingSyncRejectionCode,
	message: string,
): BillingSyncRejection {
	return { code, message };
}

function compareRows(
	input: BillingSyncInput,
	charges: readonly FocusBillingRow[],
	period: Window,
): BillingComparisonResult | BillingSyncRejection {
	try {
		return compareBilling({
			asOf: input.syncAt,
			period,
			quote: input.quote,
			charges,
			pauses: input.pauses,
			knownChargeIds: input.knownActualIds,
			thresholdBps: input.varianceThresholdBps,
		});
	} catch (error) {
		if (error instanceof DuplicateChargeError)
			return reject("DUPLICATE_PROVIDER_CHARGE", error.message);
		if (error instanceof RangeError || error instanceof TypeError)
			return reject("INVALID_SYNC_INPUT", error.message);
		throw error;
	}
}

export async function runBillingSync(
	input: BillingSyncInput,
): Promise<BillingSyncResult> {
	const rows = await input.port.fetchFocusRows({
		syncAt: input.syncAt,
		periodStart: input.periodStart,
		periodEnd: input.periodEnd,
		credentials: input.credentials,
	});
	const partial = rows.find(({ completeness }) => completeness === "partial");
	if (partial && !input.allowPartialSnapshot)
		return reject(
			"INCOMPLETE_PROVIDER_BILLING",
			`sync refused partial provider row ${partial.providerChargeId}`,
		);
	const period = { start: input.periodStart, end: input.periodEnd };
	const compared = compareRows(input, rows, period);
	if ("code" in compared) return compared;

	const imported: ActualCharge[] = [];
	for (const row of compared.newCharges) {
		const mapped = importFocusRow(row, input.syncAt);
		if ("code" in mapped) return mapped;
		imported.push(mapped);
	}
	const completeness = partial ? "partial" : "complete";
	const { windows, suppressedChargeIds } = compared;
	const importedIds = imported.map((charge) => charge.id).sort();
	const snapshotBody: JsonValue = {
		schema: "hobo.pricing.billing-sync.snapshot/v1",
		syncAt: input.syncAt,
		completeness,
		period,
		importedIds,
		suppressedChargeIds: [...suppressedChargeIds],
		windows: cloneAsJson(windows),
	};
	const reconciliationPayload: JsonValue = {
		eventId: input.eventId,
		occurredAt: input.syncAt,
		reservationId: input.reservationId,
		actualChargeIds: importedIds,
	};
	const reconciliationHash = stableHash(reconciliationPayload);

	return {
		snapshot: {
			schema: "hobo.pricing.billing-sync.snapshot/v1",
			syncAt: input.syncAt,
			snapshotHash: stableHash(snapshotBody),
			completeness,
			period,
			imported,
			suppressedChargeIds,
			windows,
			reconciliationHash,
			eventId: input.eventId,
			reservationId: input.reservationId,
		},
		reconciliation: create(ReconciliationRecordedSchema, {
			eventId: input.eventId,
			occurredAt: input.syncAt,
			reservationId: input.reservationId,
			actualCharges: [...imported],
			reconciliationHash,
		}),
	};
}

export function fixtureProviderPort(
	rows: readonly FocusBillingRow[],
): ProviderBillingPort {
	return {
		async fetchFocusRows() {
			return rows;
		},
	};
}
