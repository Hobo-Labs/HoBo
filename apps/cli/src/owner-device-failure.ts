import { setTimeout as delay } from "node:timers/promises";
import { StoreOperationUncertainError } from "@hobo/ci-cli";
import { z } from "zod";

export const OWNER_READ_ATTEMPTS = 3;

export const missingReceiptMessage =
	"HoBo has no confirmed receipt for a store change. Keep the saved sign-in. Let the original operation finish or reconcile its provider receipt before continuing. Signing in again cannot confirm the save. A trusted host with a separate authorized Bitwarden reader can offer independent delivery.";

export function relayReceiptMissing() {
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_CI_STORE_OPERATION_UNCERTAIN",
		message: missingReceiptMessage,
		data: { status: "receipt-missing", action: "reconcile-store-operation" },
	} as const;
}

const failureMessages = {
	HOBO_OWNER_STORE_RECEIPT_MISSING: missingReceiptMessage,
	HOBO_OWNER_SELECTION_INVALID:
		"No reusable sign-in. The saved selection cannot be verified.",
	HOBO_OWNER_REUSE_UNAVAILABLE: "No reusable sign-in.",
	HOBO_OWNER_PERSISTENCE_UNAVAILABLE: "Owner sign-in storage unavailable.",
	HOBO_OWNER_PERSISTENCE_FAILED:
		"No saved sign-in. The write could not be verified.",
	HOBO_OWNER_PROVIDER_REJECTED:
		"No reusable sign-in. The provider refused the saved connection.",
	HOBO_OWNER_PROVIDER_UNAVAILABLE:
		"No reusable sign-in. The provider could not verify the connection.",
	HOBO_OWNER_SESSION_CHANGED: "The selected store changed.",
	HOBO_OWNER_SESSION_EXPIRED: "No reusable sign-in. The session expired.",
	HOBO_OWNER_STORAGE_BUSY: "Owner sign-in storage unavailable after retry.",
	HOBO_OWNER_CANCELLED: "Owner device authorization ended.",
	HOBO_OWNER_PAIRING_CLOSED: "Owner device authorization ended.",
	HOBO_OWNER_ANNOUNCEMENT_FAILED: "Could not deliver the pairing code.",
	HOBO_OWNER_HOST_UNAVAILABLE: "The private owner host is unavailable.",
	HOBO_OWNER_BROWSER_UNAVAILABLE:
		"The local browser did not open the invitation. Check the default browser and retry.",
	HOBO_OWNER_ORIGIN_INVALID: "A private HTTPS origin is required.",
	HOBO_OWNER_SCOPE_REFUSED: "Owner scope refused.",
	HOBO_OWNER_CONSENT_DECLINED: "Deployment declined.",
	HOBO_OWNER_PREFLIGHT_FAILED: "Relay deployment preflight failed.",
	HOBO_OWNER_REVISION_INVALID: "Expected a pinned Git revision.",
	HOBO_OWNER_CHECKOUT_CHANGED:
		"A clean relay checkout at the approved revision is required.",
	HOBO_OWNER_POLICY_INVALID: "Invalid device store policy.",
	HOBO_OWNER_SIGN_IN: "Owner sign-in required.",
	HOBO_OWNER_SESSION_CLOSED: "Owner session closed.",
	HOBO_OWNER_MCP_UNVERIFIED:
		"Production was promoted. Authenticated MCP access is unverified.",
	HOBO_OWNER_DELIVERY_STOPPED: "Owner operation failed.",
	HOBO_OWNER_DELIVERY_UNCERTAIN:
		"Owner operation failed. Check the delivery journal before retrying.",
	HOBO_OWNER_OPERATION_FAILED: "The owner operation did not complete.",
} as const;

export type OwnerDeviceFailureCode = keyof typeof failureMessages;
export class OwnerDeviceFailure extends Error {
	constructor(readonly code: OwnerDeviceFailureCode) {
		super(failureMessages[code]);
		this.name = "OwnerDeviceFailure";
	}
}

const transient = new Set([
	"EAGAIN",
	"EBUSY",
	"EINTR",
	"EMFILE",
	"ENFILE",
	"SQLITE_BUSY",
	"ECONNRESET",
	"ETIMEDOUT",
]);
const failureCode = z.object({ code: z.string() });
export function preserveStoreReceiptFailure(
	error: Error | undefined,
): undefined {
	if (error instanceof StoreOperationUncertainError)
		throw new OwnerDeviceFailure("HOBO_OWNER_STORE_RECEIPT_MISSING");
	if (
		error instanceof OwnerDeviceFailure &&
		error.code === "HOBO_OWNER_STORE_RECEIPT_MISSING"
	)
		throw error;
	return undefined;
}

export function ownerFailure(
	error: Error | undefined,
	fallback: OwnerDeviceFailureCode,
) {
	if (error instanceof OwnerDeviceFailure) return error;
	if (error instanceof StoreOperationUncertainError)
		return new OwnerDeviceFailure("HOBO_OWNER_STORE_RECEIPT_MISSING");
	if (error instanceof Error && error.name === "AbortError")
		return new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
	if (
		failureCode.safeParse(error).data?.code === "HOBO_OWNER_SELECTION_INVALID"
	)
		return new OwnerDeviceFailure("HOBO_OWNER_SELECTION_INVALID");
	return new OwnerDeviceFailure(fallback);
}

export async function readOwnerSession<T>(
	read: () => T | Promise<T>,
	signal: AbortSignal,
	retryResult?: (value: T) => boolean,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		if (signal.aborted) throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
		try {
			const value = await read();
			if (signal.aborted) throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
			if (!retryResult?.(value) || attempt >= OWNER_READ_ATTEMPTS) return value;
		} catch (error) {
			if (signal.aborted) throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
			const code = failureCode.safeParse(error).data?.code;
			const waiting = error instanceof StoreOperationUncertainError;
			if (waiting && attempt >= OWNER_READ_ATTEMPTS)
				throw new OwnerDeviceFailure("HOBO_OWNER_STORE_RECEIPT_MISSING");
			if (!waiting && (!code || !transient.has(code)))
				throw ownerFailure(
					error instanceof Error ? error : undefined,
					"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
				);
			if (attempt >= OWNER_READ_ATTEMPTS)
				throw new OwnerDeviceFailure("HOBO_OWNER_STORAGE_BUSY");
		}
		await delay(50 * 2 ** (attempt - 1), undefined, { signal }).catch(() => {
			throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
		});
	}
}

export function checkOwnerSignal(signal: AbortSignal | undefined) {
	if (signal?.aborted) throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
}
