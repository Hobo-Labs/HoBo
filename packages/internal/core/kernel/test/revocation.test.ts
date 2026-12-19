import { describe, expect, it } from "vitest";
import {
	accessEnded,
	alreadyGone,
	providerIssuedId,
	RevocationUnconfirmedError,
	requireAccessEnded,
	revocationFromStatus,
	revocationUnknown,
	revoked,
} from "../src/revocation.js";

const id = providerIssuedId("s_1234567890");
const HTTP_STATUSES = Array.from({ length: 500 }, (_, index) => index + 100);

describe("revocation outcomes", () => {
	it("counts only the documented success statuses as revoked", () => {
		const ended = HTTP_STATUSES.filter((status) =>
			accessEnded(revocationFromStatus(id, status, [202, 204])),
		);
		expect(ended).toEqual([202, 204]);
	});

	it("leaves 404 and 410 unknown and refuses to confirm them", () => {
		for (const status of [404, 410]) {
			const outcome = revocationFromStatus(id, status, [204]);
			expect(outcome).toEqual({
				kind: "unknown",
				reason: `provider answered ${status} for s_1234567890; documented success is 204`,
			});
			expect(() => requireAccessEnded(outcome)).toThrow(
				RevocationUnconfirmedError,
			);
		}
	});

	it("confirms a revoke or a provider-confirmed absence", () => {
		expect(requireAccessEnded(revoked(id))).toEqual({ kind: "revoked", id });
		expect(requireAccessEnded(alreadyGone(id, "status terminated"))).toEqual({
			kind: "already-gone",
			id,
			evidence: "status terminated",
		});
		expect(accessEnded(revocationUnknown("timeout"))).toBe(false);
	});

	it("refuses a blank provider id", () => {
		expect(() => providerIssuedId(" ")).toThrow(TypeError);
	});
});
