import type { CdContext } from "../ports.js";

export type OnCallResponder = Readonly<{ responderId: string; level: number }>;

export interface RotationSource {
	onCall(
		input: Readonly<{ rotationId: string; atMs: number }>,
		ctx: CdContext,
	): Promise<readonly OnCallResponder[]>;
}

export type PageRequest = Readonly<{
	escalationId: string;
	idempotencyKey: string;
	step: number;
	responderId: string;
	previousResponderId?: string;
	title: string;
	details?: string;
	pageRef?: string;
}>;

export type PageOutcome =
	| Readonly<{ status: "accepted"; pageRef: string }>
	| Readonly<{ status: "rejected"; code: string }>;

export type DeliveryReceipt = Readonly<{
	receiptId: string;
	responderId: string;
	deliveredAtMs: number;
}>;

export type HumanDecision = Readonly<{
	evidenceId: string;
	responderId: string;
	decision: "acknowledged" | "resolved";
	answeredAtMs: number;
}>;

export type PageObservation = Readonly<{
	deliveries: readonly DeliveryReceipt[];
	decision?: HumanDecision;
}>;

export interface PageReceiver {
	page(input: PageRequest, ctx: CdContext): Promise<PageOutcome>;
	observe(
		input: Readonly<{ pageRef: string }>,
		ctx: CdContext,
	): Promise<PageObservation>;
}
