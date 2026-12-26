import { createHash } from "node:crypto";

export function setupDigestOf(setup: string): string {
	return `sha256:${createHash("sha256").update(setup).digest("hex")}`;
}

export function usd(micros: number): string {
	const cents = Math.ceil(micros / 10_000);
	return `USD ${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
