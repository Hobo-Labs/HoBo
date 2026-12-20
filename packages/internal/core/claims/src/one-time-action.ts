import type { Instant } from "./types.js";

export type OneTimeActionRef = {
	readonly id: string;
	readonly audience: string;
	readonly expiresAt: Instant;
};

export type RedeemedOneTimeAction = {
	readonly id: string;
	readonly value: string;
};

export type ActionCipher = {
	seal(plaintext: string): string;
	open(sealed: string): string;
};

export type OneTimeActionAudit = {
	readonly id: string;
	readonly outcome:
		| "stored"
		| "redeemed"
		| "replayed"
		| "expired"
		| "revoked"
		| "denied";
	readonly at: Instant;
};
