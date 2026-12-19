import type { JsonValue } from "@hobo/core/json";
import { isJsonObject } from "@hobo-labs/core/json-value";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	CAPTURE_SECRET_TOOL,
	createSecretCaptureApp,
	SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY,
	type SecretCaptureApp,
	type SecretCaptureOutcome,
	SUBMIT_SECRET_VALUE_TOOL,
} from "../src/index.js";
import {
	memoryConnector,
	SPECS,
	sealAsTheFormDoes,
} from "./secret-capture-support.js";

const APPS = { apps: true, formElicitation: false, urlElicitation: false };
const CAPTURED_NAMES = ["HOBO_CI_WEBHOOK_SECRET", "DEPLOY_TOKEN"] as const;
type CapturedName = (typeof CAPTURED_NAMES)[number];

type OpenedForm = {
	ticketId: string;
	name: CapturedName;
	key: { kty: "EC"; crv: "P-256"; x: string; y: string };
	formTokens: string[];
};

type World = {
	app: SecretCaptureApp;
	stored: (name: CapturedName) => Promise<string | undefined>;
};

type Model = {
	current: Map<CapturedName, OpenedForm>;
	retired: OpenedForm[];
	stored: Map<CapturedName, string>;
	submitted: Set<string>;
};

function resultOf(outcome: SecretCaptureOutcome) {
	if (outcome.kind !== "result") throw new Error("expected a tool result");
	return outcome.result;
}

function openedForm(outcome: SecretCaptureOutcome): OpenedForm {
	const shown = resultOf(outcome);
	const form = shown._meta?.[SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY];
	if (!isJsonObject(shown.structuredContent) || !isJsonObject(form))
		throw new Error("an open MCP App capture carries a view-only form");
	const parsed = JSON.parse(
		JSON.stringify({ ...shown.structuredContent, ...form }),
	);
	return {
		ticketId: parsed.ticketId,
		name: parsed.name,
		key: parsed.key,
		formTokens: [parsed.formToken],
	};
}

function newWorld(): World {
	const store = memoryConnector();
	const app = createSecretCaptureApp({
		specs: SPECS,
		connector: store.connector,
	});
	return {
		app,
		async stored(name) {
			const port = name === "DEPLOY_TOKEN" ? store.deploy : store.runtime;
			const read = await port.access(name);
			return read.status === "ok" ? read.material : undefined;
		},
	};
}

async function storeMatchesModel(model: Model, world: World): Promise<void> {
	for (const name of CAPTURED_NAMES)
		expect(await world.stored(name)).toBe(model.stored.get(name));
}

const valueArb = fc.string({
	unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789"),
	minLength: 32,
	maxLength: 48,
});

type PresentedToken =
	| Readonly<{ kind: "absent" }>
	| Readonly<{ kind: "guessed"; value: JsonValue }>
	| Readonly<{ kind: "another-ticket's" }>
	| Readonly<{ kind: "altered-own"; at: number }>;

const presentedArb: fc.Arbitrary<PresentedToken> = fc.oneof(
	fc.constant({ kind: "absent" } as const),
	fc.record({
		kind: fc.constant("guessed" as const),
		value: fc.oneof(
			fc.string(),
			fc.base64String({ minLength: 43, maxLength: 44 }),
			fc.integer(),
			fc.constant(null),
			fc.dictionary(fc.string(), fc.string()),
		),
	}),
	fc.constant({ kind: "another-ticket's" } as const),
	fc.record({
		kind: fc.constant("altered-own" as const),
		at: fc.nat(),
	}),
);

const ticketIdArb = fc.oneof(
	fc.constant("current"),
	fc.constant("retired"),
	fc
		.base64String({ minLength: 24, maxLength: 24 })
		.map((raw) => `cap_${raw.replace(/[+/=]/gu, "A").slice(0, 22)}`),
);

function presentedToken(
	presented: PresentedToken,
	target: OpenedForm,
	model: Model,
): JsonValue | undefined {
	if (presented.kind === "absent") return undefined;
	if (presented.kind === "guessed") return presented.value;
	if (presented.kind === "another-ticket's") {
		const other = [...model.current.values(), ...model.retired].find(
			(form) => form.ticketId !== target.ticketId,
		);
		return other?.formTokens.at(-1) ?? "";
	}
	const own = target.formTokens.at(-1) ?? "";
	const index = presented.at % own.length;
	const swapped = own[index] === "A" ? "B" : "A";
	return `${own.slice(0, index)}${swapped}${own.slice(index + 1)}`;
}

class OpenCommand implements fc.AsyncCommand<Model, World> {
	constructor(
		readonly name: CapturedName,
		readonly replace: boolean,
	) {}
	check(): boolean {
		return true;
	}
	async run(model: Model, world: World): Promise<void> {
		const outcome = await world.app.callTool(
			CAPTURE_SECRET_TOOL,
			{ name: this.name, replace: this.replace },
			APPS,
		);
		const previous = model.current.get(this.name);
		if (
			previous !== undefined &&
			!this.replace &&
			!model.submitted.has(previous.ticketId)
		) {
			const again = openedForm(outcome);
			expect(again.ticketId).toBe(previous.ticketId);
			previous.formTokens.push(...again.formTokens);
			return;
		}
		if (previous !== undefined && !this.replace) return;
		const opened = openedForm(outcome);
		if (previous !== undefined) model.retired.push(previous);
		model.current.set(this.name, opened);
		const visible = JSON.stringify([
			resultOf(outcome).content,
			resultOf(outcome).structuredContent,
		]);
		for (const token of opened.formTokens) expect(visible).not.toContain(token);
		expect(visible).not.toContain(opened.key.x);
	}
	toString(): string {
		return `open(${this.name}, replace=${this.replace})`;
	}
}

class ForgedSubmitCommand implements fc.AsyncCommand<Model, World> {
	constructor(
		readonly name: CapturedName,
		readonly ticket: string,
		readonly presented: PresentedToken,
		readonly value: string,
	) {}
	check(model: Model): boolean {
		return model.current.has(this.name);
	}
	async run(model: Model, world: World): Promise<void> {
		const current = model.current.get(this.name);
		if (current === undefined) return;
		const target =
			this.ticket === "current"
				? current
				: this.ticket === "retired"
					? (model.retired.at(-1) ?? current)
					: { ...current, ticketId: this.ticket };
		const formToken = presentedToken(this.presented, target, model);
		const sealed = await sealAsTheFormDoes(target, this.value);
		const answer = resultOf(
			await world.app.callTool(
				SUBMIT_SECRET_VALUE_TOOL,
				{
					ticketId: target.ticketId,
					...(formToken === undefined ? undefined : { formToken }),
					sealed,
				},
				APPS,
			),
		);
		expect(answer.isError).toBe(true);
		expect(answer.structuredContent).toMatchObject({
			code: "SECRET_CAPTURE_UNKNOWN_TICKET",
		});
		await storeMatchesModel(model, world);
	}
	toString(): string {
		return `forge(${this.name}, ${this.ticket}, ${JSON.stringify(this.presented)})`;
	}
}

class OwnerSubmitCommand implements fc.AsyncCommand<Model, World> {
	constructor(
		readonly name: CapturedName,
		readonly value: string,
	) {}
	check(model: Model): boolean {
		const form = model.current.get(this.name);
		return form !== undefined && !model.submitted.has(form.ticketId);
	}
	async run(model: Model, world: World): Promise<void> {
		const form = model.current.get(this.name);
		if (form === undefined) return;
		const answer = resultOf(
			await world.app.callTool(
				SUBMIT_SECRET_VALUE_TOOL,
				{
					ticketId: form.ticketId,
					formToken: form.formTokens.at(-1) ?? "",
					sealed: await sealAsTheFormDoes(form, this.value),
				},
				APPS,
			),
		);
		expect(answer.isError).toBe(false);
		model.stored.set(this.name, this.value);
		model.submitted.add(form.ticketId);
		await storeMatchesModel(model, world);
	}
	toString(): string {
		return `owner(${this.name})`;
	}
}

const nameArb = fc.constantFrom(...CAPTURED_NAMES);

describe("the MCP App form's authority", () => {
	it("refuses every submission that does not carry the token its form was given", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.commands(
					[
						fc
							.tuple(nameArb, fc.boolean())
							.map(([name, replace]) => new OpenCommand(name, replace)),
						fc
							.tuple(nameArb, ticketIdArb, presentedArb, valueArb)
							.map(
								([name, ticket, presented, value]) =>
									new ForgedSubmitCommand(name, ticket, presented, value),
							),
						fc
							.tuple(nameArb, valueArb)
							.map(([name, value]) => new OwnerSubmitCommand(name, value)),
					],
					{ maxCommands: 12 },
				),
				async (commands) => {
					const world = newWorld();
					try {
						await fc.asyncModelRun(
							() => ({
								model: {
									current: new Map(),
									retired: [],
									stored: new Map(),
									submitted: new Set(),
								},
								real: world,
							}),
							commands,
						);
					} finally {
						await world.app.close();
					}
				},
			),
			{ numRuns: 60 },
		);
	});
});
