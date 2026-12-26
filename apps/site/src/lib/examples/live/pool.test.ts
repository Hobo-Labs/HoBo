import { describe, expect, it } from "vitest";
import {
	deployPool,
	type Place,
	type PoolRule,
	type PoolState,
	places,
	planPool,
} from "./pool.js";

const state = (change: Partial<PoolState> = {}): PoolState => ({
	notReady: new Set(),
	local: true,
	companion: true,
	excluded: new Set(),
	keys: new Map([["vercel", "token"]]),
	failed: new Set(),
	...change,
});
const routed = (rule: PoolRule, change?: Partial<PoolState>) =>
	planPool(places, rule, state(change)).provision.map(({ place }) => place);

describe("routing pool", () => {
	it("routes to every configured target without a selection", () => {
		expect(routed("all")).toEqual([
			"browser",
			"cloudflare",
			"netlify",
			"vercel",
		]);
		expect(routed("standby")).toEqual(["browser", "cloudflare"]);
		expect(routed("single")).toEqual(["cloudflare"]);
		expect(routed("private")).toEqual(["browser"]);
	});
	it("runs at once on a fresh page and says what each other target needs", () => {
		const plan = planPool(
			places,
			"all",
			state({ companion: false, keys: new Map() }),
		);
		expect(plan.provision.map(({ place }) => place)).toEqual([
			"browser",
			"netlify",
		]);
		expect(Object.fromEntries(plan.skipped)).toEqual({
			cloudflare: "Set up",
			vercel: "Add token",
		});
	});
	it("never deploys to a target whose readiness is unknown", () => {
		const plan = planPool(
			places,
			"all",
			state({ notReady: new Set(["netlify"]) }),
		);
		expect(plan.provision.map(({ place }) => place)).not.toContain("netlify");
		expect(plan.skipped.get("netlify")).toBe("Not ready");
	});
	it("routes around targets that are off or cannot run the app", () => {
		expect(routed("single", { excluded: new Set(["cloudflare"]) })).toEqual([
			"netlify",
		]);
		expect(routed("standby", { local: false })).toEqual([
			"cloudflare",
			"netlify",
		]);
		expect(planPool(places, "standby", state()).skipped.get("vercel")).toBe(
			"Next in line",
		);
	});
	it("moves a failed deployment to the next target and never repeats one", async () => {
		const failed = new Set<Place>();
		const tried: Place[] = [];
		const done = await deployPool(
			() => planPool(places, "single", state({ failed })),
			async (place) => {
				tried.push(place);
				if (place !== "vercel") throw new Error("down");
			},
			(place) => failed.add(place),
		);
		expect(tried).toEqual(["cloudflare", "netlify", "vercel"]);
		expect(done).toEqual(["vercel"]);
	});
});
