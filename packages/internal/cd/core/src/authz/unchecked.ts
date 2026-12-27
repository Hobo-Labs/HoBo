import { redactProviderText } from "@hobo/redaction";
import { refuse } from "../builds/reasons.js";
import type { CdContext, Refusal } from "../ports.js";

export const UNCHECKED_AUTHORITY = Object.freeze({
	AUTHORITY_UNAVAILABLE: {
		message: "Release authority could not be checked",
		remediation:
			"A dependency failed before the authority check finished. Restore it, inspect the release, then submit a new request. A recorded request returns this answer again.",
	},
	CANCELLED: {
		message: "The request ended before its authority check finished",
		remediation:
			"The request was cancelled before its authority check finished. Inspect the release, then submit a new request. A recorded request returns this answer again.",
	},
} as const);
export type UncheckedReason = keyof typeof UNCHECKED_AUTHORITY;

export class AuthorityUnchecked extends Error {
	override readonly name = "AuthorityUnchecked";
	constructor(
		readonly reason: UncheckedReason,
		readonly detail?: string,
	) {
		const { message } = UNCHECKED_AUTHORITY[reason];
		super(detail ? `${message} (${detail})` : message);
	}
}

function isUnchecked(code: string): code is UncheckedReason {
	return Object.hasOwn(UNCHECKED_AUTHORITY, code);
}

export function uncheckedRefusal(
	refusal: Refusal,
): AuthorityUnchecked | undefined {
	const [first] = refusal.reasons;
	return first && isUnchecked(first.code)
		? new AuthorityUnchecked(first.code, first.subject || undefined)
		: undefined;
}

export function safeCause<T>(error: T): string {
	if (!(error instanceof Error)) return "unknown failure";
	const code = "code" in error ? ` ${String(error.code)}` : "";
	return redactProviderText(`${error.name}${code}: ${error.message}`, 200);
}

export function unchecked<T>(
	error: T,
	ctx: Pick<CdContext, "signal">,
): AuthorityUnchecked {
	if (error instanceof AuthorityUnchecked) return error;
	return ctx.signal?.aborted
		? new AuthorityUnchecked("CANCELLED")
		: new AuthorityUnchecked("AUTHORITY_UNAVAILABLE", safeCause(error));
}

export function lapsedLease(): AuthorityUnchecked {
	return new AuthorityUnchecked(
		"AUTHORITY_UNAVAILABLE",
		"the controller no longer holds the Camp lease",
	);
}

export async function checked<T>(
	ctx: Pick<CdContext, "signal">,
	check: () => Promise<T>,
): Promise<T> {
	try {
		return await check();
	} catch (error) {
		throw unchecked(error, ctx);
	}
}

export function assertActive(ctx: Pick<CdContext, "signal">): void {
	if (ctx.signal?.aborted) throw new AuthorityUnchecked("CANCELLED");
}

export function refuseUnchecked<T>(
	error: T,
	ctx: Pick<CdContext, "signal">,
): Refusal {
	const { reason, message, detail } = unchecked(error, ctx);
	const { remediation } = UNCHECKED_AUTHORITY[reason];
	return refuse(reason, message, remediation, detail);
}
