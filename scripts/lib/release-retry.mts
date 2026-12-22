export type CdReason = {
	readonly code?: string;
	readonly message?: string;
	readonly structured?: {
		readonly credentialRef?: string;
		readonly requestedScope?: string;
		readonly detailKind?: string;
	};
};

export type ReleaseObservation = Readonly<{
	observed?: string;
	observedReasons?: readonly CdReason[];
}>;

export type ReleaseDriveState = ReleaseObservation &
	Readonly<{
		state: string;
		reasons: readonly CdReason[];
		retrying?: boolean;
	}>;

export type ReleaseRetry = (at: ReleaseDriveState) => boolean;

export const TERMINAL_PROMOTION_STATES: ReadonlySet<string> = new Set([
	"PROMOTION_STATE_PROMOTED",
	"PROMOTION_STATE_REJECTED",
	"PROMOTION_STATE_FAILED",
	"PROMOTION_STATE_ROLLED_BACK",
	"PROMOTION_STATE_SUPERSEDED",
]);

export const RELEASE_RETRYABLE_BLOCK_PASSES = 5;

export const RELEASE_RETRYABLE_BLOCK_CODES: ReadonlySet<string> = new Set([
	"RESOLVER_PROVIDER_REJECTED",
	"reconcile-cancelled",
]);

export const codesOf = (reasons: readonly CdReason[] | undefined) =>
	(reasons ?? []).map((r) => r.code ?? "").filter((c) => c !== "");

export function isRetryableReleaseBlock(at: ReleaseDriveState): boolean {
	if (at.observed !== "RECONCILE_STATUS_BLOCKED") return false;
	if (TERMINAL_PROMOTION_STATES.has(at.state)) return false;
	const codes = codesOf(at.observedReasons);
	return (
		codes.length > 0 &&
		codes.every((code) => RELEASE_RETRYABLE_BLOCK_CODES.has(code))
	);
}

export function releaseRetryBudget() {
	let blocked = 0;
	return {
		blocked: () => blocked,
		retry(at: ReleaseDriveState, passesLeft: number): boolean {
			blocked = isRetryableReleaseBlock(at) ? blocked + 1 : 0;
			return (
				blocked > 0 &&
				blocked < RELEASE_RETRYABLE_BLOCK_PASSES &&
				passesLeft > 0
			);
		},
	};
}

export async function runReleasePass(
	steps: Readonly<{
		advance(): Promise<void>;
		reconcile(): Promise<ReleaseObservation>;
		settle(): Promise<void>;
		promotion(): Promise<Pick<ReleaseDriveState, "state" | "reasons">>;
	}>,
	retry: ReleaseRetry,
): Promise<ReleaseDriveState> {
	await steps.advance();
	const observation = await steps.reconcile();
	const blocked = { ...(await steps.promotion()), ...observation };
	if (retry(blocked)) return { ...blocked, retrying: true };
	await steps.settle();
	return { ...(await steps.promotion()), ...observation };
}
