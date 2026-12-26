import type { ParsedExecutionEvidence } from "@hobo/core/execution-evidence";
import { describeExecution } from "./execution.js";
import { guideElement } from "./guide-element.js";

export function showExecution(
	panel: HTMLElement,
	evidence: ParsedExecutionEvidence,
) {
	const get = (selector: string) => guideElement(panel, selector);
	const { label, detail, runUrl } = describeExecution(evidence, Date.now());
	get("[data-execution-label]").textContent = label;
	get("[data-execution-detail]").textContent = detail;
	const run = get("[data-execution-run]");
	run.hidden = !runUrl;
	if (runUrl) run.setAttribute("href", runUrl);
	else run.removeAttribute("href");
}
