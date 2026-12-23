import { isFresh } from "@hobo/core/freshness";
import {
	checkYardAttestation,
	type ParsedYardAttestation,
} from "../_generated/cue/yard_attestation/parse.js";
import { parseJsonText } from "../artifacts/json.js";
import type { Digest } from "../ports.js";
import { sha256Digest } from "../sources/json.js";
import { verifyHoboJwt } from "./hobo-jwt.js";
import type { HoboJwtPolicy } from "./trust-policy.js";

export type SignedYardAttestation = Readonly<{
	statement: string;
	token: string;
}>;

export type YardAttestationPolicy = Readonly<{
	engineDigest: Digest;
	maxAgeMs: number;
	trust: HoboJwtPolicy;
	signers: ReadonlyMap<string, string>;
	read: (yardId: string) => Promise<SignedYardAttestation | undefined>;
}>;

export type YardAttestationRefusal = Readonly<{
	kind: "missing" | "untrusted" | "mismatch";
	detail: string;
}>;

function parseStatement(statement: string): ParsedYardAttestation | undefined {
	const checked = checkYardAttestation(parseJsonText(statement));
	return checked.ok ? checked.value : undefined;
}

export async function refuseYardAttestation(
	policy: YardAttestationPolicy,
	yardId: string,
	now: () => number,
): Promise<YardAttestationRefusal | undefined> {
	const signed = await policy.read(yardId);
	const nowMs = now();
	if (signed === undefined)
		return { kind: "missing", detail: "no policy-engine attestation" };
	const verified = await verifyHoboJwt(
		signed.token,
		sha256Digest(signed.statement),
		{ ...policy.trust, now: Math.floor(nowMs / 1000) },
	);
	if (!verified.ok) return { kind: "untrusted", detail: verified.detail };
	const enrolled = policy.signers.get(yardId);
	if (enrolled === undefined || verified.signer !== enrolled)
		return {
			kind: "untrusted",
			detail: "the signer is not the identity enrolled for this Yard",
		};
	const attestation = parseStatement(signed.statement);
	if (attestation === undefined)
		return { kind: "untrusted", detail: "the statement is malformed" };
	if (!isFresh(attestation.attestedAtMs, nowMs, policy.maxAgeMs, 0))
		return {
			kind: "untrusted",
			detail: `the statement is not from the last ${policy.maxAgeMs} ms`,
		};
	if (attestation.yardId !== yardId)
		return {
			kind: "mismatch",
			detail: `the statement names Yard ${attestation.yardId}`,
		};
	if (attestation.engineDigest !== policy.engineDigest)
		return {
			kind: "mismatch",
			detail: `the Yard runs policy engine ${attestation.engineDigest}, not ${policy.engineDigest}`,
		};
	return undefined;
}
