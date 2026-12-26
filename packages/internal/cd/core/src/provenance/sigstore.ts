import { bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import tufSeeds from "@sigstore/tuf/seeds.json" with { type: "json" };
import {
	type SignedEntity,
	type Signer,
	toSignedEntity,
	toTrustMaterial,
	Verifier,
} from "@sigstore/verify";
import {
	errorCodeOf,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonText,
} from "../artifacts/json.js";

export function publicGoodSeedRoot(): JsonObject {
	const seeds: JsonValue = tufSeeds;
	const seed = isJsonObject(seeds)
		? seeds["https://tuf-repo-cdn.sigstore.dev"]
		: undefined;
	const targets = isJsonObject(seed) ? seed.targets : undefined;
	const encoded = isJsonObject(targets)
		? targets["trusted_root.json"]
		: undefined;
	const parsed = isJsonString(encoded)
		? parseJsonText(Buffer.from(encoded, "base64").toString("utf8"))
		: undefined;
	if (!isJsonObject(parsed))
		throw new Error(
			"the sigstore public-good seed carries no trusted_root.json",
		);
	return parsed;
}

export type SigstoreTrust = Readonly<{ verifier: Verifier }>;

export function sigstoreTrust(
	trustedRoot: JsonObject,
	thresholds: Readonly<{ ctlogThreshold: number; tlogThreshold: number }>,
): SigstoreTrust {
	const material = toTrustMaterial(TrustedRoot.fromJSON(trustedRoot));
	return {
		verifier: new Verifier(material, {
			ctlogThreshold: thresholds.ctlogThreshold,
			tlogThreshold: thresholds.tlogThreshold,
		}),
	};
}

export type SigstoreResult =
	| Readonly<{ ok: true; subjectAlternativeName: string; issuer: string }>
	| Readonly<{
			ok: false;
			stage: "bundle" | "payload" | "signature";
			detail: string;
	  }>;

const IN_TOTO_PAYLOAD_TYPE = "application/vnd.in-toto+json";

type Entity =
	| Readonly<{ ok: true; entity: SignedEntity }>
	| Readonly<{ ok: false; result: SigstoreResult }>;

function signedEntity(bundle: JsonObject, statement: Uint8Array): Entity {
	let parsed: ReturnType<typeof bundleFromJSON>;
	try {
		parsed = bundleFromJSON(bundle);
	} catch (error) {
		return {
			ok: false,
			result: { ok: false, stage: "bundle", detail: errorCodeOf(error) },
		};
	}
	const envelope = bundle.dsseEnvelope;
	try {
		if (!isJsonObject(envelope))
			return {
				ok: true,
				entity: toSignedEntity(parsed, Buffer.from(statement)),
			};
		if (envelope.payloadType !== IN_TOTO_PAYLOAD_TYPE)
			return {
				ok: false,
				result: {
					ok: false,
					stage: "payload",
					detail: "payloadType is not application/vnd.in-toto+json",
				},
			};
		const payload = isJsonString(envelope.payload)
			? Buffer.from(envelope.payload, "base64")
			: undefined;
		if (payload === undefined || !payload.equals(Buffer.from(statement)))
			return {
				ok: false,
				result: {
					ok: false,
					stage: "payload",
					detail: "the DSSE payload is not the statement",
				},
			};
		return { ok: true, entity: toSignedEntity(parsed) };
	} catch (error) {
		return {
			ok: false,
			result: { ok: false, stage: "bundle", detail: errorCodeOf(error) },
		};
	}
}

export function verifySigstoreBundle(
	trust: SigstoreTrust,
	bundle: JsonObject,
	statement: Uint8Array,
): SigstoreResult {
	const entity = signedEntity(bundle, statement);
	if (!entity.ok) return entity.result;
	let signer: Signer;
	try {
		signer = trust.verifier.verify(entity.entity);
	} catch (error) {
		return { ok: false, stage: "signature", detail: errorCodeOf(error) };
	}
	return {
		ok: true,
		subjectAlternativeName: signer.identity?.subjectAlternativeName ?? "",
		issuer: signer.identity?.extensions?.issuer ?? "",
	};
}

export function enforceSigstorePolicy(
	trust: SigstoreTrust,
	bundle: JsonObject,
	statement: Uint8Array,
	policy: Readonly<{ subjectAlternativeName: string; issuer: string }>,
): boolean {
	const entity = signedEntity(bundle, statement);
	if (!entity.ok) return false;
	try {
		trust.verifier.verify(entity.entity, {
			subjectAlternativeName: policy.subjectAlternativeName,
			extensions: { issuer: policy.issuer },
		});
		return true;
	} catch {
		return false;
	}
}
