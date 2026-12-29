import type { Plan } from "@hobo/ai/policy";

type Receipt = Pick<NonNullable<Plan["chosen"]>, "estimate"> &
	Pick<Plan, "task">;
const cost = (cents: number) => Number(cents.toPrecision(4)) + "¢";
export function taskSummary(box: HTMLElement, plan?: Plan, receipt?: Receipt) {
	box.replaceChildren();
	const task = receipt ? receipt.task : plan?.task;
	box.hidden = !task;
	if (!task) return;
	const title = document.createElement("strong");
	title.textContent =
		task.tier + " · " + task.category + " · Estimated cost per success";
	box.append(title);
	const chosen = receipt ? receipt.estimate : plan?.chosen?.estimate;
	if (chosen) {
		const detail = document.createElement("p");
		const evidence = chosen.evidence;
		const link = document.createElement("a");
		link.textContent = evidence.name;
		if (evidence.url) {
			link.href = evidence.url;
			link.target = "_blank";
			link.rel = "noreferrer";
		}
		detail.append(
			cost(chosen.attemptCents) +
				" per attempt ÷ " +
				Number(evidence.percent.toFixed(2)) +
				"% on ",
			link,
			" ≈ " + cost(chosen.perSuccessCents) + " per success",
		);
		box.append(detail);
	}
	if (!receipt)
		for (const row of plan?.prices ?? []) {
			const estimate = row.estimate;
			if (!estimate?.qualified || !row.withinBudget || row === plan?.chosen)
				continue;
			const line = document.createElement("p");
			line.textContent =
				row.provider +
				" · " +
				row.name +
				" · " +
				cost(estimate.perSuccessCents) +
				" per success";
			box.append(line);
		}
	const note = document.createElement("p");
	note.textContent =
		"Benchmark scores approximate success across similar tasks. The limit applies to one request.";
	box.append(note);
}
