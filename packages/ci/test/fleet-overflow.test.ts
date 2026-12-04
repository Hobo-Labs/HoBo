import { describe, expect, it } from "vitest";
import {
	DEFAULT_GITHUB_MACHINE_TYPE,
	isGithubLatestLabel,
	isIsolatedFleetProvider,
	isOverflowRunnerLabel,
	queuedDemandLabels,
	shouldAbortIsolatedFleetLease,
} from "../src/fleet-overflow.js";

describe("fleet overflow labels", () => {
	it("rejects ubuntu-latest and accepts a concrete GitHub-hosted image", () => {
		expect(isGithubLatestLabel("ubuntu-latest")).toBe(true);
		expect(isGithubLatestLabel(" ubuntu-latest ")).toBe(true);
		expect(isGithubLatestLabel("ubuntu-24.04")).toBe(false);
		expect(DEFAULT_GITHUB_MACHINE_TYPE).toBe("ubuntu-24.04");
	});

	it("treats a single ARC or GitHub machine label as overflow (not hobo JIT)", () => {
		expect(isOverflowRunnerLabel(["ubuntu-24.04"])).toBe(true);
		expect(isOverflowRunnerLabel(["hobo-arc"])).toBe(true);
		expect(isOverflowRunnerLabel(["hobo"])).toBe(false);
		expect(isOverflowRunnerLabel(["hobo-trunk"])).toBe(false);
		expect(isOverflowRunnerLabel(["hobo", "hobo-trunk"])).toBe(false);
	});

	it("stamps queued demand with the concrete runs-on for github gh-actions offers", () => {
		expect(
			queuedDemandLabels("github", "gh-actions", "ubuntu-24.04", ["hobo"]),
		).toEqual(["ubuntu-24.04"]);
		expect(
			queuedDemandLabels("github", "gh-actions", "ubuntu-24.04", ["hobo"]),
		).not.toEqual(["hobo"]);
		expect(queuedDemandLabels("github", "", "ubuntu-24.04", ["hobo"])).toEqual([
			"hobo",
		]);
	});

	it("keeps hobo labels for isolated and non-gh-actions offers", () => {
		expect(
			queuedDemandLabels("kubernetes", "gh-actions", "hobo-isolated-worker", [
				"hobo-trunk",
			]),
		).toEqual(["hobo-trunk"]);
		expect(
			queuedDemandLabels(
				"kubernetes",
				"isolated-container",
				"hobo-isolated-worker",
				["hobo"],
			),
		).toEqual(["hobo"]);
		expect(
			queuedDemandLabels("kubernetes", "gh-actions", "hobo-arc", ["hobo"]),
		).toEqual(["hobo-arc"]);
	});
});

describe("isIsolatedFleetProvider", () => {
	it("does not treat kubernetes gh-actions ARC as isolated", () => {
		expect(
			isIsolatedFleetProvider("kubernetes", "gh-actions", "hobo-arc"),
		).toBe(false);
	});

	it("treats the hobo box worker as isolated", () => {
		expect(
			isIsolatedFleetProvider(
				"hobo-box-worker",
				"isolated-container",
				"hobo-isolated-worker",
			),
		).toBe(true);
	});

	it("excludes Kubernetes from box-worker isolation even on the box label", () => {
		expect(
			isIsolatedFleetProvider(
				"kubernetes",
				"isolated-container",
				"hobo-isolated-worker",
			),
		).toBe(false);
		expect(
			isIsolatedFleetProvider("kubernetes", "isolated-container", "hobo-arc"),
		).toBe(false);
		expect(
			isIsolatedFleetProvider("github", "gh-actions", "ubuntu-24.04"),
		).toBe(false);
	});

	it("locally aborts only Vercel and box leases", () => {
		expect(shouldAbortIsolatedFleetLease("vercel")).toBe(true);
		expect(shouldAbortIsolatedFleetLease("hobo-box-worker")).toBe(true);
		expect(shouldAbortIsolatedFleetLease("github")).toBe(false);
		expect(shouldAbortIsolatedFleetLease("kubernetes")).toBe(false);
	});
});
