import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_SECRET_STORE_OFFERS,
	parseSecretStoreEvidence,
	parseSecretStoreOffer,
	readSecretStoreBinding,
	SECRET_STORE_KINDS,
	SecretStoreEvidenceSchema,
	SecretStoreOfferSchema,
	selectSecretStore,
} from "../src/index.js";

const NOW = new Date("2026-11-12T10:00:00.000Z");
const evidence = (kind: string, available: boolean, detail = "") =>
	parseSecretStoreEvidence(
		create(SecretStoreEvidenceSchema, { kind, available, detail }),
	);

describe("secretless first (ADR-0179 amendment)", () => {
	it("says how a workload signs in to each secrets manager", () => {
		expect(
			DEFAULT_SECRET_STORE_OFFERS.map((offer) => [
				offer.provider,
				offer.runtimeAuth,
			]),
		).toEqual([
			["infisical", "workload-identity"],
			["infisical", "workload-identity"],
			["1password", "stored-token"],
			["bitwarden", "stored-token"],
		]);
	});

	it("never routes the relay to a stored-token store", () => {
		const onlyTokens = DEFAULT_SECRET_STORE_OFFERS.filter(
			(offer) => offer.runtimeAuth === "stored-token",
		);
		let message = "";
		try {
			selectSecretStore({
				offers: onlyTokens,
				evidence: onlyTokens.map((offer) => evidence(offer.kind, true)),
				now: new Date("2026-11-12T00:00:00Z"),
			});
		} catch (error) {
			message = String(error);
		}
		expect(message).toContain("stored 1password token");
		expect(message).toContain("stored bitwarden token");
	});
});

describe("the default offers", () => {
	it("prefer the stores the relay reads with its own identity", () => {
		expect(DEFAULT_SECRET_STORE_OFFERS.map((offer) => offer.kind)).toEqual([
			"infisical-cloud-attach",
			"infisical-self-hosted",
			"1password-attach",
			"bitwarden-attach",
		]);
		expect(SECRET_STORE_KINDS).toHaveLength(4);
		for (const offer of DEFAULT_SECRET_STORE_OFFERS) {
			expect(offer.sourceUrl).toMatch(/^https:\/\//u);
			expect(offer.checkedAt).toBe("2026-11-12");
		}
	});

	it("refuse a provider claim URL without a deadline", () => {
		expect(() =>
			parseSecretStoreOffer(
				create(SecretStoreOfferSchema, {
					kind: "team-vault",
					provider: "team",
					runtimeAuth: "workload-identity",
					preference: 2,
					claimMechanism: "provider-claim-url",
					claimWindowMinutes: 0,
					runtimeBinding: "designed",
					cost: "x",
					availability: "y",
					sourceUrl: "https://example.com/",
					checkedAt: "2026-11-12",
				}),
			),
		).toThrow(/constraints/u);
	});
});

describe("routing secrets.config-service/v1 at deploy time", () => {
	it("routes to Infisical Cloud with OIDC Auth by default, the owner's choice", () => {
		const route = selectSecretStore({
			offers: DEFAULT_SECRET_STORE_OFFERS,
			evidence: [
				evidence("infisical-self-hosted", true),
				evidence("infisical-cloud-attach", true),
			],
			now: NOW,
		});
		expect(route.selection.selectedKind).toBe("infisical-cloud-attach");
		expect(route.selection.capability).toBe("secrets.config-service/v1");
		expect(route.selection.skipped).toEqual([]);
		expect(route.selection.decidedAt).toBe(NOW.toISOString());
	});

	it("passes over stores the relay cannot read yet, saying why", () => {
		const designed = parseSecretStoreOffer(
			create(SecretStoreOfferSchema, {
				kind: "team-vault",
				provider: "team",
				runtimeAuth: "workload-identity",
				preference: 9,
				claimMechanism: "owner-sign-in",
				claimWindowMinutes: 0,
				runtimeBinding: "designed",
				cost: "x",
				availability: "y",
				sourceUrl: "https://example.com/",
				checkedAt: "2026-11-12",
			}),
		);
		let message = "";
		try {
			selectSecretStore({
				offers: [...DEFAULT_SECRET_STORE_OFFERS, designed],
				evidence: [
					evidence(
						"infisical-cloud-attach",
						false,
						"no Infisical organization",
					),
					evidence(
						"infisical-self-hosted",
						false,
						"no fresh compute fleet host",
					),
					evidence("team-vault", true),
				],
				now: NOW,
			});
		} catch (error) {
			message = String(error);
		}
		expect(message).toContain(
			"the relay cannot read this store yet (runtime binding designed, not built)",
		);
		expect(message).toContain("no Infisical organization");
	});

	it("falls to self-hosted Infisical only when the owner has no Infisical Cloud organization", () => {
		const route = selectSecretStore({
			offers: DEFAULT_SECRET_STORE_OFFERS,
			evidence: [
				evidence("infisical-cloud-attach", false, "no Infisical organization"),
				evidence("infisical-self-hosted", true),
			],
			now: NOW,
		});
		expect(route.selection.selectedKind).toBe("infisical-self-hosted");
		expect(route.selection.skipped.map((skip) => skip.reason)).toEqual([
			"no Infisical organization",
		]);
	});

	it("refuses with every reason when nothing is available", () => {
		expect(() =>
			selectSecretStore({
				offers: DEFAULT_SECRET_STORE_OFFERS,
				evidence: [],
				now: NOW,
			}),
		).toThrow(/no offer can provide secrets\.config-service\/v1/u);
	});

	it("refuses evidence that hides why an offer is unavailable", () => {
		expect(() => evidence("team-vault", false)).toThrow(/why/u);
		expect(() => evidence("invalid kind", true)).toThrow(/kind/u);
	});
});

describe("the committed binding", () => {
	const fixtures = path.join(
		path.dirname(fileURLToPath(import.meta.url)),
		"..",
		"data-models",
		"fixtures",
	);
	it.each(readdirSync(path.join(fixtures, "valid")))(
		"reads valid %s",
		(name) => {
			const text = readFileSync(path.join(fixtures, "valid", name), "utf8");
			expect(readSecretStoreBinding(text).endpoint).toMatch(/^https:\/\//u);
		},
	);
	it.each(readdirSync(path.join(fixtures, "invalid")))(
		"refuses invalid %s",
		(name) => {
			const text = readFileSync(path.join(fixtures, "invalid", name), "utf8");
			expect(() => readSecretStoreBinding(text)).toThrow(/constraints|kind/u);
		},
	);
});
