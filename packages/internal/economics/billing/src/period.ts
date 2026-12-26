import { utcBillingMonth } from "@hobo/economics-calculator";

export function periodAt(instant: string): string {
	return instant.slice(0, 7);
}

export function periodEndsAtMs(periodId: string): number {
	return utcBillingMonth(Date.parse(`${periodId}-01T00:00:00Z`)).endsAtMs;
}

export function periodAfter(periodId: string): string {
	return utcBillingMonth(periodEndsAtMs(periodId)).id;
}
