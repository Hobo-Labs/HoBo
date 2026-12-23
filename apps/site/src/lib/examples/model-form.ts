import type {
	ModelChoice,
	ModelDeclared,
} from "@hobo/example-nod/src/first-use.ts";
import { guideElement } from "./guide-element.js";
import type { HostingModel } from "./live/hosting-costs.js";
import type { Region } from "./live/hosting-needs.js";
import {
	type ModelAnswer,
	type ModelLine,
	modelChoice,
	modelStep,
	pathFor,
	regionConflict,
} from "./live/model-step.js";

export type ModelQuestion = {
	readonly answer: ModelAnswer;
	readonly pageModel: HostingModel | undefined;
};

export function choiceRecord(clock: () => number) {
	let events: ModelDeclared[] = [];
	let opened = clock();
	let consented = false;
	return {
		open() {
			if (!events.length) opened = clock();
		},
		consent(value: boolean) {
			consented = value;
			if (!value) events = [];
		},
		add(choice: ModelChoice) {
			if (!consented) return;
			const elapsedMs = Math.max(0, Math.round(clock() - opened));
			events = [...events, { kind: "model-declared", choice, elapsedMs }];
		},
		events: (): readonly ModelDeclared[] => events,
	};
}

function rows(lines: readonly ModelLine[]) {
	return lines.map(({ label, value, link }) => {
		const row = document.createElement("div");
		const term = document.createElement("dt");
		term.textContent = label;
		const detail = document.createElement("dd");
		detail.textContent = value;
		if (link) {
			const anchor = document.createElement("a");
			anchor.textContent = link.text;
			anchor.href = link.href;
			anchor.target = "_blank";
			anchor.rel = "noreferrer";
			detail.append(" ", anchor);
		}
		row.append(term, detail);
		return row;
	});
}

export function modelForm(dialog: HTMLElement) {
	const panel = guideElement<HTMLElement>(dialog, "[data-model-step]");
	const get = (selector: string) => guideElement<HTMLElement>(panel, selector);
	const facts = get("[data-model-facts]");
	const unconfirmed = get("[data-model-unconfirmed]");
	const charge = get("[data-model-charge]");
	const accept = guideElement<HTMLInputElement>(panel, "[name=model-charge]");
	const consent = guideElement<HTMLInputElement>(panel, "[name=model-study]");
	const trace = guideElement<HTMLTextAreaElement>(panel, "[data-model-trace]");
	const conflict = guideElement<HTMLElement>(dialog, "[data-model-region]");
	const radios = [
		...panel.querySelectorAll<HTMLInputElement>("[name=nod-model]"),
	];
	const record = choiceRecord(() => performance.now());
	let question: ModelQuestion | undefined;
	let answer: ModelAnswer | undefined;
	const say = (el: HTMLElement, text: string) => {
		if (el.textContent !== text) el.textContent = text;
		el.hidden = !text;
	};

	function draw() {
		const path = pathFor(answer?.choice);
		const step =
			answer && question && modelStep(path, answer, question.pageModel);
		facts.hidden = !step?.lines.length;
		facts.replaceChildren(...rows(step?.lines ?? []));
		unconfirmed.hidden = !step?.unconfirmed.length;
		guideElement(unconfirmed, "dl").replaceChildren(
			...rows(step?.unconfirmed ?? []),
		);
		charge.hidden = accept.disabled = !step?.charge;
		accept.checked = !!step?.charge && step.charge.terms === answer?.accepted;
		guideElement(charge, "span").textContent = step?.charge?.text ?? "";
		say(get("[data-model-status]"), step?.status ?? "");
		get("[data-model-help]").hidden = answer?.choice !== "none";
		trace.hidden = !consent.checked;
		trace.value = JSON.stringify(record.events());
		return step;
	}
	for (const radio of radios)
		radio.oninput = () => {
			answer = { choice: modelChoice(radio.value), accepted: undefined };
			if (answer.choice) record.add(answer.choice);
			draw();
		};
	accept.oninput = () => {
		if (!answer || !question) return;
		const step = modelStep(pathFor(answer.choice), answer, question.pageModel);
		answer = {
			...answer,
			accepted: accept.checked ? step.charge?.terms : undefined,
		};
		draw();
	};
	consent.oninput = () => {
		record.consent(consent.checked);
		if (answer?.choice) record.add(answer.choice);
		draw();
	};

	return {
		show(next: ModelQuestion | undefined) {
			question = next;
			answer = next?.answer;
			panel.hidden = !next;
			for (const radio of radios) {
				radio.disabled = !next;
				radio.checked = radio.value === answer?.choice;
			}
			record.open();
			draw();
		},
		answer: () => answer,
		offers: () =>
			!answer ||
			!question ||
			modelStep(pathFor(answer.choice), answer, question.pageModel).offer,
		region: (region: Region | undefined) =>
			say(
				conflict,
				region && answer ? regionConflict(pathFor(answer.choice), region) : "",
			),
	};
}
