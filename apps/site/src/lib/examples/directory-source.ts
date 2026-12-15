import { createHash } from "node:crypto";
import { parseAppDirectory } from "../../_generated/cue/data_models/parse.js";
import type {
	AppListing,
	BrowserCheck,
} from "../../_generated/cue/data_models/types.js";
import { matchingCheck } from "./app-directory.js";
import { recipesForExample } from "./app-recipe-terms.js";
import { type ExampleCatalogEntry, loadExamplesCatalog } from "./catalog.js";
import {
	IN_PAGE_STATION_TARGETS,
	resolveStationDeployPlan,
} from "./controller.js";
import { mergeBudgetPolicy, resolveDeployPlan } from "./policy-planner.js";
import { buildBrowserStationGuestSource } from "./runtime/guest-source.js";

const version = "0447bd09b8157dbd0838b16c1f0ef82f9e8e6beb";
const checked = {
	revision: "0447bd09b8157dbd0838b16c1f0ef82f9e8e6beb",
	target: "browser-wasm",
	checked: "2026-12-14",
	started: true,
	firstUse: true,
	cleared: true,
} as const;
const browser = {
	mode: "browser",
	repository: "Hobo-Labs/HoBo",
	revision: version,
	prerequisite:
		"A browser with JavaScript and WebAssembly. No account or hosting fee.",
	persistent: false,
} as const;

const listings: readonly Omit<AppListing, "recipes">[] = [
	{
		id: "nod",
		title: "Nod",
		job: "Get personal assistance",
		mode: "self-host",
		outcome:
			"Ask your personal assistant to put today’s errands in order. Pick up the same conversation tomorrow.",
		repository: "n8n-io/nod",
		revision: "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
		prerequisite:
			"You’ll need your own Linux computer and an AI model. Run one locally or use a provider that may charge for replies.",
		custody:
			"Your computer stores your chats. A model you connect can receive your messages and files.",
		persistent: true,
		steps: [
			"Check your computer and model options.",
			"Start Nod on your computer with HoBo.",
			"Open Nod and ask for your first plan.",
		],
	},
	{
		...browser,
		id: "todo-api",
		title: "To-do list",
		job: "Organize tasks",
		outcome: "Make a list and check off a task.",
		custody: "Tasks stay in this tab. Reset or reload to clear them.",
		steps: ["Type a task and press Enter.", "Check the box next to the task."],
		check: {
			...checked,
			app: "todo-api",
			digest:
				"sha256:47f02abdde0b423b85c45d6b6f6875a2eb64617efbe784f45b168c1279643d48",
		},
	},
	{
		...browser,
		id: "hello-world",
		title: "Personal greeting",
		job: "Try a first app",
		outcome: "See a welcome message with your name.",
		custody: "Your name stays in this tab. Reset or reload to clear it.",
		steps: ["Enter a name and press Enter to see the greeting."],
		check: {
			...checked,
			app: "hello-world",
			digest:
				"sha256:c7bffce62954c9dcb66c87c291d664eaaddb62092587b6e236e9f192cbc244ab",
		},
	},
];

function hash(input: string) {
	return `sha256:${createHash("sha256").update(input).digest("hex")}`;
}

function supportedCheck(
	app: Omit<AppListing, "recipes">,
	example: ExampleCatalogEntry,
): BrowserCheck | undefined {
	if (example.deployKind !== "browser-wit") return;
	const pool = resolveStationDeployPlan(
		example.topology.yards,
		new Set(IN_PAGE_STATION_TARGETS),
		"local-only",
	);
	const plan = resolveDeployPlan(
		pool.provision.map(({ target }) => target),
		mergeBudgetPolicy(example.appPolicy, example.deploymentPolicy),
		example.topology.allowedYardIds ?? example.topology.junction.yardIds,
	);
	if (
		plan.provision.length !== 1 ||
		plan.provision[0]?.target.id !== "browser-wasm"
	)
		return;
	return matchingCheck(app, hash(JSON.stringify(example)), app.check);
}

export function directoryFor(examples: readonly ExampleCatalogEntry[]) {
	const apps: AppListing[] = [];
	const byId = new Map(examples.map((example) => [example.id, example]));
	if (byId.size !== examples.length)
		throw new TypeError("examples.id must be unique");
	for (const { check, ...app } of listings) {
		const example = byId.get(app.id);
		if (app.mode === "browser" && !example) continue;
		if (apps.some((entry) => entry.id === app.id))
			throw new TypeError(`apps.${app.id} is already listed`);
		const observed = example && supportedCheck({ ...app, check }, example);
		const listing: AppListing = {
			...app,
			recipes: example
				? recipesForExample(example).map((term) => term.recipeId)
				: [],
		};
		if (observed) listing.check = observed;
		apps.push(listing);
	}
	return parseAppDirectory({ schemaVersion: "hobo.app-directory/v1", apps });
}

export async function appDirectory() {
	const examples = await loadExamplesCatalog();
	return {
		directory: directoryFor(examples),
		examples,
		sourceDigest: hash(buildBrowserStationGuestSource(examples)),
	};
}
