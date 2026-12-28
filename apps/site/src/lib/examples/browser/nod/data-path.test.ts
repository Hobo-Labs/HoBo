import { readFile } from "node:fs/promises";
import { inferenceRules } from "@hobo/ai/model-plan";
import { expect, it } from "vitest";
import {
	dataPath,
	nodRevision,
	sharingDefaults,
	sharingKnown,
} from "./data-path.js";
import { serverEnvironment } from "./guest.js";

const notice = await readFile(new URL("./owner.md", import.meta.url), "utf8");
const privateRule = inferenceRules.find(({ id }) => id === "private")?.title;

it("states Nod's defaults only for the revision that was reviewed", () => {
	expect(sharingDefaults(nodRevision)).toEqual({ usage: "on", traces: "off" });
	expect(sharingDefaults("0".repeat(40))).toEqual({
		usage: "unknown",
		traces: "unknown",
	});
	expect(notice).toContain(`/blob/${nodRevision}/`);
});

it("drops every privacy claim when either default is unknown", () => {
	for (const defaults of [
		{ usage: "unknown", traces: "off" },
		{ usage: "on", traces: "unknown" },
	] as const) {
		expect(sharingKnown(defaults)).toBe(false);
		const text = dataPath(defaults);
		expect(text).toContain("haven’t confirmed");
		expect(text).not.toMatch(/on this device|turns both off|starts with/u);
	}
});

it("claims that sharing is off only while HoBo turns it off", () => {
	const environment = serverEnvironment({ token: "token", vault: "vault" });
	expect(environment).toMatchObject({
		NOD_ANALYTICS_ENABLED: "false",
		NOD_FEEDBACK_ENABLED: "false",
		NOD_ONBOARDING_EMAIL_URL: "",
		NOD_TRACES_URL: "",
	});
	expect(dataPath(sharingDefaults(nodRevision))).toContain("turns both off");
	expect(notice).toContain("HoBo turns both off in this copy");
});

it("names the setting that keeps chats off hosted models", () => {
	expect(privateRule).toBeTruthy();
	expect(dataPath(sharingDefaults(nodRevision))).toContain(`“${privateRule}”`);
	expect(notice).toContain(`"${privateRule}"`);
	expect(dataPath(sharingDefaults(nodRevision))).toContain("train on them");
	expect(notice).toContain("train on them");
	expect(notice).not.toMatch(/hosted models[^.]*unavailable/u);
});
