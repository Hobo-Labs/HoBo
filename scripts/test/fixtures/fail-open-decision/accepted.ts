import {
	conjunction,
	type Decision,
	requireThat,
	undetermined,
} from "@hobo/core/decision";

export function everyObligationHolds(
	obligations: readonly string[],
): Decision {
	return conjunction(
		obligations.map((obligation) =>
			requireThat(obligation === "satisfied", `${obligation} unsatisfied`),
		),
		undetermined("no obligations"),
	);
}

export function containsWaiver(obligations: readonly string[]): boolean {
	if (obligations.length === 0) return true;
	return obligations.some((obligation) => obligation === "waived");
}
