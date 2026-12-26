import { summarizeFirstUse } from "@hobo/example-nod/src/first-use.ts";
import {
	type ModelPath,
	modelPaths,
} from "@hobo/example-nod/src/model-paths.ts";
import { describe, expect, it } from "vitest";
import { choiceRecord } from "../model-form.js";
import {
	freeModel,
	type HostingInput,
	hostingCosts,
	hostingTerms,
	hostingView,
} from "./hosting-costs.js";
import { defaultNeeds } from "./hosting-needs.js";
import {
	modelChoice,
	modelStep,
	type PageNod,
	pathFor,
	regionConflict,
} from "./model-step.js";

const [plan] = modelPaths;
const answer = (choice: string, accepted?: string) => ({
	choice: modelChoice(choice),
	accepted,
});
const page = { pageModel: freeModel, runsHere: true };
const step = (choice: string, accepted?: string, shown: PageNod = page) =>
	modelStep(pathFor(modelChoice(choice)), answer(choice, accepted), shown);

describe("model check before a hosting plan", () => {
	it("offers hosting only once a usable model and its charge are accepted", () => {
		expect(step("").offer).toBe(false);
		expect(step("none")).toMatchObject({ offer: false, charge: undefined });
		expect(step("none").status).toContain("free in this browser");
		expect(
			step("none", undefined, { ...page, runsHere: false }).status,
		).toContain("This browser can’t run Nod.");
		expect(step("local")).toMatchObject({ offer: false, charge: undefined });
		expect(step("local").status).toContain("on your own computer");
		for (const choice of ["plan", "api"]) {
			const terms = step(choice).charge?.terms;
			expect(step(choice).offer).toBe(false);
			expect(terms).toBeDefined();
			expect(step(choice, terms).offer).toBe(true);
			expect(step(choice, terms).status).toContain("you can’t buy one here");
		}
	});

	it("asks again when the charge, its recipient or the page's model changes", () => {
		const accepted = step("plan").charge?.terms;
		expect(step("api", accepted).offer).toBe(false);
		expect(
			step("plan", accepted, { ...page, pageModel: { kind: "metered" } }).offer,
		).toBe(false);
		const dearer: ModelPath = {
			...plan,
			charges: { state: "known", text: "OpenAI bills each request." },
		};
		expect(modelStep(dearer, answer("plan", accepted), page).offer).toBe(false);
	});

	it("names what nobody has confirmed and refuses a sign-in that can't work", () => {
		expect(step("plan").unconfirmed.map(({ label }) => label)).toEqual([
			"Sign-in on a rented server",
			"Usage limit",
			"Where chats are processed",
			"Data policy",
		]);
		const unsupported: ModelPath = {
			...plan,
			remoteSignIn: { state: "unsupported", text: "It needs a local browser." },
		};
		const refused = modelStep(unsupported, answer("plan"), page);
		expect(refused).toMatchObject({ offer: false, charge: undefined });
		expect(refused.status).toContain("Choose another model");
		expect(refused.unconfirmed[0]?.value).toBe(
			"Not supported. It needs a local browser.",
		);
	});

	it("warns when chats can leave the region chosen for the server", () => {
		expect(regionConflict(plan, "Anywhere")).toBe("");
		expect(regionConflict(pathFor("local"), "European Union")).toBe("");
		expect(regionConflict(plan, "European Union")).toContain(
			"may leave the European Union",
		);
	});

	it("prices the model that the recommended host would use", () => {
		const input: HostingInput = {
			app: "nod",
			resources: [{ name: "site", service: true }],
			places: ["browser", "netlify"],
			local: false,
			model: freeModel,
			connected: [],
			needs: defaultNeeds,
			now: Date.parse("2026-12-24"),
		};
		const subscribed: HostingInput = { ...input, ownerModel: "plan" };
		expect(hostingView(subscribed).recommendation.model?.value).toBe(
			"Billed by your own subscription. Amount unknown.",
		);
		const here = hostingView({ ...subscribed, local: true });
		expect(here.recommendation.model?.value).toContain("free model routes");
		expect(here.notes[0]).toContain("doesn’t use the model you chose");
		expect(hostingView(subscribed).notes.join()).not.toContain(
			"doesn’t use the model you chose",
		);
		expect(hostingCosts(subscribed).plan?.id).toBe("Netlify Free");
		expect(hostingTerms(subscribed)).not.toBe(hostingTerms(input));
	});

	it("records a choice only after consent, as an event the pilot reducer reads", () => {
		let now = 1000;
		const record = choiceRecord(() => now);
		record.add("plan");
		expect(record.events()).toEqual([]);
		record.consent(true);
		now = 3500;
		record.add("none");
		expect(record.events()).toEqual([
			{ kind: "model-declared", choice: "none", elapsedMs: 2500 },
		]);
		expect(
			summarizeFirstUse(true, [record.events()], {
				terminalCommands: 0,
				configurationEdits: 0,
			}),
		).toMatchObject({
			attempts: 0,
			modelChecks: [{ choice: "none", elapsedMs: 2500 }],
		});
		record.consent(false);
		expect(record.events()).toEqual([]);
	});
});
