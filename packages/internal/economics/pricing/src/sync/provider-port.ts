import { randomUUID } from "node:crypto";
import type { FocusBillingRow } from "../_generated/cue/billing_record/types.js";

export { parseFocusBillingRow } from "../_generated/cue/billing_record/parse.js";
export type {
	ApprovedQuote,
	FocusBillingRow,
	Pause,
} from "../_generated/cue/billing_record/types.js";

export type SyntheticProviderCredentials = Readonly<{
	authorization: string;
}>;

export type ProviderBillingFetchRequest = Readonly<{
	syncAt: string;
	periodStart: string;
	periodEnd: string;
	credentials: SyntheticProviderCredentials;
}>;

export interface ProviderBillingPort {
	fetchFocusRows(
		request: ProviderBillingFetchRequest,
	): Promise<readonly FocusBillingRow[]>;
}

export function createSyntheticProviderCredentials(): SyntheticProviderCredentials {
	return {
		authorization: `Bearer synth-${randomUUID()}`,
	};
}
