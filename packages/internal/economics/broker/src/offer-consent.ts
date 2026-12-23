import type { Message } from "@bufbuild/protobuf";
import { isJsonObject, type JsonValue } from "@hobo/core/json";
import type { OfferConsent as OfferConsentMessage } from "./_generated/broker_pb.js";
import { checkOfferConsent } from "./_generated/cue/data_models/parse.js";
import type { OfferConsent as OfferConsentWire } from "./_generated/cue/data_models/types.js";

export type OfferConsent = Readonly<Omit<OfferConsentMessage, keyof Message>>;

export function offerConsentFromWire(wire: OfferConsentWire): OfferConsent {
	return Object.freeze({
		offerDigest: wire.offer_digest,
		topologyDigest: wire.topology_digest,
		resolutionDigest: wire.resolution_digest,
		catalogDigest: wire.catalog_digest,
		acceptanceDigest: wire.acceptance_digest,
	});
}

const WIRE_FIELDS: ReadonlyMap<string, keyof OfferConsentWire> = new Map([
	["offerDigest", "offer_digest"],
	["topologyDigest", "topology_digest"],
	["resolutionDigest", "resolution_digest"],
	["catalogDigest", "catalog_digest"],
	["acceptanceDigest", "acceptance_digest"],
]);

export const OFFER_CONSENT_REQUIREMENT =
	"consent must hold the sha256 digests of the offer, topology, resolution, catalog and acceptance, and nothing else";

export function parseOfferConsent(
	value: JsonValue | undefined,
): OfferConsent | undefined {
	if (!isJsonObject(value)) return undefined;
	const checked = checkOfferConsent(
		Object.fromEntries(
			Object.entries(value).map(([field, digest]) => [
				WIRE_FIELDS.get(field) ?? `unexpected:${field}`,
				digest,
			]),
		),
	);
	return checked.ok ? offerConsentFromWire(checked.value) : undefined;
}
