/**
 * Stable HoBo error codes for the Neon claimable-Postgres driver.
 *
 * Provider text is never interpolated verbatim: an upstream error body has
 * carried a connection string before, and an error message is the one string
 * that reliably reaches a log, a receipt, and a support ticket.
 */

import { isJsonString } from "@hobo/core/json-value";
import {
	createProviderRedactor,
	type ProviderRedactionProfile,
} from "@hobo/redaction";
import type { NeonErrorEnvelope } from "./api.js";

export const PROVIDER_ERROR_CODES = [
	"PROVIDER_RATE_LIMITED",
	"PROVIDER_AUTH_FAILED",
	"PROVIDER_CONTRACT_CHANGED",
	"PROVIDER_OPERATION_AMBIGUOUS",
	"PROVISIONING_CONFLICT",
	"LEASE_EXPIRED",
	"CLAIM_EXPIRED",
	"CLAIM_NOT_VERIFIED",
	"MIGRATION_FAILED",
	"SECRET_CUSTODY_UNAVAILABLE",
] as const;

export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

export type ProviderErrorDetail = Readonly<
	Record<string, string | number | boolean>
>;

export type ProviderErrorOptions = {
	/** Safe to repeat the operation verbatim. Ambiguity is never retryable. */
	readonly retryable?: boolean;
	readonly retryAfterMs?: number;
	readonly detail?: ProviderErrorDetail;
	readonly cause?: Error;
};

export { containsControlChar } from "@hobo/redaction";

/** The provider's own patterns, on top of the shared ones. */
export const NEON_REDACTION_PROFILE: ProviderRedactionProfile = {
	patterns: [
		/https?:\/\/claimable\.neon\.tech\/claim\S*/gi,
		/\b[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\b/gi,
		/\bnpg_[\u017F\u212AA-Za-z0-9_-]{4,}/gi,
	],
	decodePercent: true,
};

const providerRedactor = createProviderRedactor(NEON_REDACTION_PROFILE);

/**
 * Replace anything credential-shaped with a marker and flatten control
 * characters so provider text cannot forge a log record. The text is
 * percent-decoded fully first, so an encoded credential is found too. The
 * shared redactor (`@hobo/provider-redaction`) holds the shapes, the
 * window and the cut; Neon adds its claim URL, project UUIDs and `npg_`
 * passwords.
 */
export function redactProviderText(text: string, maxLength = 256): string {
	return providerRedactor(text, maxLength);
}

export class NeonProviderError extends Error {
	readonly code: ProviderErrorCode;
	readonly retryable: boolean;
	readonly retryAfterMs?: number;
	readonly detail: ProviderErrorDetail;

	constructor(
		code: ProviderErrorCode,
		message: string,
		options: ProviderErrorOptions = {},
	) {
		super(
			redactProviderText(message),
			options.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = "NeonProviderError";
		this.code = code;
		this.retryable = options.retryable ?? false;
		if (options.retryAfterMs !== undefined)
			this.retryAfterMs = options.retryAfterMs;
		this.detail = Object.freeze(
			Object.fromEntries(
				Object.entries(options.detail ?? {}).map(([key, value]) => [
					key,
					/idempotency|project.?id|claim.?url|assertion/i.test(key)
						? "[redacted]"
						: isJsonString(value)
							? redactProviderText(value)
							: value,
				]),
			),
		);
	}

	/** Receipt-safe projection. Already redacted by construction. */
	toJSON() {
		return {
			name: this.name,
			code: this.code,
			message: this.message,
			retryable: this.retryable,
			...(this.retryAfterMs !== undefined
				? { retryAfterMs: this.retryAfterMs }
				: undefined),
			detail: this.detail,
		};
	}
}

export function isProviderError<T>(value: T): value is T & NeonProviderError {
	return value instanceof NeonProviderError;
}

const PROVIDER_CODE_ERRORS = new Map<
	string,
	readonly [ProviderErrorCode, string]
>([
	[
		"invalid_grant",
		[
			"CLAIM_NOT_VERIFIED",
			"Neon no longer accepts this project's identity: the project was claimed, or it expired. If someone claimed it, get its new connection string from the Neon organization that owns it",
		],
	],
	[
		"project_claimed",
		[
			"CLAIM_NOT_VERIFIED",
			"someone claimed this project, and Neon revoked its connection string. Get a new one from the Neon organization that owns it",
		],
	],
	[
		"project_expired",
		["LEASE_EXPIRED", "this project expired before anyone claimed it"],
	],
	[
		"claim_in_progress",
		[
			"PROVISIONING_CONFLICT",
			"someone is claiming this project. Finish that claim, or ask for a new link after its 15 minutes end",
		],
	],
]);

export function providerErrorForStatus(
	status: number,
	options: {
		readonly operation: "create" | "exchange" | "read" | "claim";
		readonly body?: string;
		readonly envelope?: NeonErrorEnvelope;
		readonly retryAfterMs?: number;
	},
): NeonProviderError {
	const body =
		options.body === undefined ? "" : redactProviderText(options.body, 180);
	const detail = {
		status,
		operation: options.operation,
		...(options.envelope ? { providerCode: options.envelope.code } : undefined),
		...(body ? { body } : undefined),
	};
	if (status >= 500 && options.operation === "create")
		return new NeonProviderError(
			"PROVIDER_OPERATION_AMBIGUOUS",
			`Claimable Neon returned ${status} to a create; the project may or may not exist`,
			{ detail },
		);
	const known =
		options.envelope && PROVIDER_CODE_ERRORS.get(options.envelope.code);
	if (known !== undefined)
		return new NeonProviderError(known[0], known[1], { detail });
	const retryable =
		options.envelope?.retryable ?? (status === 429 || status >= 500);
	if (status === 429)
		return new NeonProviderError(
			"PROVIDER_RATE_LIMITED",
			"Claimable Neon returned 429",
			{
				retryable,
				...(options.retryAfterMs !== undefined
					? { retryAfterMs: options.retryAfterMs }
					: undefined),
				detail,
			},
		);
	if (status === 401 || status === 403)
		return new NeonProviderError(
			"PROVIDER_AUTH_FAILED",
			`Claimable Neon returned ${status}`,
			{ detail, retryable },
		);
	if (status === 404)
		return new NeonProviderError(
			"PROVISIONING_CONFLICT",
			"this project is not present at Claimable Neon",
			{ detail, retryable },
		);
	if (status === 409)
		return new NeonProviderError(
			"PROVISIONING_CONFLICT",
			"Claimable Neon returned 409",
			{ detail, retryable },
		);
	return new NeonProviderError(
		"PROVIDER_CONTRACT_CHANGED",
		status >= 500
			? `Claimable Neon returned ${status}`
			: `Claimable Neon returned an unexpected ${status}`,
		{ detail, retryable },
	);
}
