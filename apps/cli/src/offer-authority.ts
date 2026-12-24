import {
	createPrivateKey,
	createPublicKey,
	hkdfSync,
	type KeyObject,
	sign as signBytes,
	verify as verifyBytes,
} from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type DeploymentOffer,
	type DeploymentOfferDecline,
	type OfferOwner,
	type OfferSigner,
	verifyDecline,
} from "@hobo/manifest-recipes";
import { sha256Of } from "@hobo/manifest-trust";
import { isJsonObject, isJsonString, parseJsonValue } from "./json.js";
import { ownerClaimKey, ownerSubjectOf } from "./one-time-action-store-file.js";

const ALGORITHM = "ed25519";
const OFFER_OWNER_FILE = "claims/offer-owner.json";
const SIGNING_LABEL = "hobo.offer-signing/v1";
const ED25519_PKCS8_PREFIX = Buffer.from(
	"302e020100300506032b657004220420",
	"hex",
);

export interface OfferAuthority {
	readonly signer: OfferSigner;
	readonly owner: OfferOwner;
	readonly publicKey: string;
}

export class OfferOwnerError extends Error {
	readonly code: "HOBO_OFFER_UNAUTHORIZED" | "HOBO_OFFER_OWNER_UNKNOWN";
	constructor(code: OfferOwnerError["code"], message: string) {
		super(message);
		this.name = "OfferOwnerError";
		this.code = code;
	}
}

function encodePublicKey(key: KeyObject): string {
	return key.export({ type: "spki", format: "der" }).toString("base64");
}

function decodePublicKey(publicKey: string): KeyObject {
	try {
		return createPublicKey({
			key: Buffer.from(publicKey, "base64"),
			format: "der",
			type: "spki",
		});
	} catch {
		throw new OfferOwnerError(
			"HOBO_OFFER_OWNER_UNKNOWN",
			"The recorded offer owner is malformed.",
		);
	}
}

function ownerFrom(subjectRef: string, publicKey: string): OfferOwner {
	const key = decodePublicKey(publicKey);
	const keyId = sha256Of(publicKey);
	return {
		subjectRef,
		verify: (signature) =>
			signature.algorithm === ALGORITHM &&
			signature.keyId === keyId &&
			verifyBytes(
				null,
				Buffer.from(signature.payloadDigest, "utf8"),
				key,
				Buffer.from(signature.signature, "base64"),
			),
	};
}

export function ownerOfferAuthority(home: string): OfferAuthority {
	const claimKey = ownerClaimKey(home);
	const seed = Buffer.from(
		hkdfSync("sha256", claimKey, Buffer.alloc(0), SIGNING_LABEL, 32),
	);
	const privateKey = createPrivateKey({
		key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
		format: "der",
		type: "pkcs8",
	});
	const publicKey = encodePublicKey(createPublicKey(privateKey));
	return {
		publicKey,
		owner: ownerFrom(ownerSubjectOf(claimKey), publicKey),
		signer: {
			algorithm: ALGORITHM,
			keyId: sha256Of(publicKey),
			sign: (payloadDigest) =>
				signBytes(
					null,
					Buffer.from(payloadDigest, "utf8"),
					privateKey,
				).toString("base64"),
		},
	};
}

function pinnedOwner(home: string) {
	let text: string;
	try {
		text = readFileSync(join(home, OFFER_OWNER_FILE), "utf8");
	} catch {
		return undefined;
	}
	const pin = parseJsonValue(text);
	if (
		!isJsonObject(pin) ||
		!isJsonString(pin.subjectRef) ||
		!isJsonString(pin.publicKey)
	)
		throw new OfferOwnerError(
			"HOBO_OFFER_OWNER_UNKNOWN",
			"The recorded offer owner is malformed.",
		);
	return { subjectRef: pin.subjectRef, publicKey: pin.publicKey };
}

export function pinOfferOwner(home: string, authority: OfferAuthority): void {
	const path = join(home, OFFER_OWNER_FILE);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	try {
		writeFileSync(
			path,
			`${JSON.stringify({
				subjectRef: authority.owner.subjectRef,
				publicKey: authority.publicKey,
			})}\n`,
			{ flag: "wx", mode: 0o600 },
		);
	} catch {
		const pin = pinnedOwner(home);
		if (
			pin?.subjectRef !== authority.owner.subjectRef ||
			pin.publicKey !== authority.publicKey
		)
			throw new OfferOwnerError(
				"HOBO_OFFER_UNAUTHORIZED",
				"Another owner key already decides offers for this HoBo home.",
			);
	}
}

export function recordedOfferOwner(home: string): OfferOwner {
	const pin = pinnedOwner(home);
	if (pin === undefined)
		throw new OfferOwnerError(
			"HOBO_OFFER_OWNER_UNKNOWN",
			"This HoBo home has no recorded offer owner.",
		);
	return ownerFrom(pin.subjectRef, pin.publicKey);
}

export function withdrawalHolds(
	withdrawal: {
		readonly offer: DeploymentOffer;
		readonly decline: DeploymentOfferDecline;
	},
	owner: OfferOwner,
	nowMs: number,
): boolean {
	return verifyDecline({
		decline: withdrawal.decline,
		offer: withdrawal.offer,
		nowMs,
		issuer: { verify: () => true },
		owner,
	});
}
