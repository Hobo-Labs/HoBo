import { describe, expect, it } from "vitest";

import { describeDeployTarget } from "../src/deploy-preflight.js";

describe("describeDeployTarget", () => {
	it("selects Cloudflare (live) when token + account id are present", () => {
		const d = describeDeployTarget({
			CLOUDFLARE_API_TOKEN: "cf-tok",
			CLOUDFLARE_ACCOUNT_ID: "acct-1",
		});
		expect(d.backend).toBe("cloudflare");
		expect(d.live).toBe(true);
		expect(d.activate).toEqual([]);
	});

	it("takes Cloudflare over Vercel when both are set (precedence)", () => {
		const d = describeDeployTarget({
			CLOUDFLARE_API_TOKEN: "cf-tok",
			CLOUDFLARE_ACCOUNT_ID: "acct-1",
			VERCEL_TOKEN: "vc-tok",
		});
		expect(d.backend).toBe("cloudflare");
	});

	it("selects Vercel (live) when only VERCEL_TOKEN is present", () => {
		const d = describeDeployTarget({ VERCEL_TOKEN: "vc-tok" });
		expect(d.backend).toBe("vercel");
		expect(d.live).toBe(true);
	});

	it("falls back to in-memory and lists how to activate each real backend", () => {
		const d = describeDeployTarget({});
		expect(d.backend).toBe("in-memory");
		expect(d.live).toBe(false);
		expect(d.activate).toEqual([
			{ backend: "vercel", missing: ["VERCEL_TOKEN"] },
			{
				backend: "cloudflare",
				missing: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
			},
		]);
	});

	it("reports the exact missing Cloudflare var when only one of the pair is set", () => {
		const d = describeDeployTarget({ CLOUDFLARE_API_TOKEN: "cf-tok" });
		expect(d.backend).toBe("in-memory");
		const cf = d.activate.find((a) => a.backend === "cloudflare");
		expect(cf?.missing).toEqual(["CLOUDFLARE_ACCOUNT_ID"]);
	});

	it("treats empty-string env vars as absent", () => {
		const d = describeDeployTarget({ VERCEL_TOKEN: "" });
		expect(d.backend).toBe("in-memory");
	});
});

describe("resolver lane", () => {
	it("reports Cloudflare’s funding requirements", () => {
		const target = describeDeployTarget({
			CLOUDFLARE_API_TOKEN: "t",
			CLOUDFLARE_ACCOUNT_ID: "a",
		});
		expect(target.backend).toBe("cloudflare");
		expect(target.lane).toBe("resolver");
		expect(target.summary).toContain("authoritative hosting budget");
		expect(target.summary).toContain("native liability evidence");
	});

	it("selects the Vercel resolver when a token is present", () => {
		expect(describeDeployTarget({ VERCEL_TOKEN: "t" }).lane).toBe("resolver");
	});

	it("reports in-memory execution without credentials", () => {
		const target = describeDeployTarget({});
		expect(target.backend).toBe("in-memory");
		expect(target.lane).toBe("in-memory");
		expect(target.live).toBe(false);
	});
});
