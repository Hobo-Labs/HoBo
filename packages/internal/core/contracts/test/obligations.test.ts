import { expect, it } from "vitest";
import { obligationStanding } from "../src/obligations.js";

const deadline = "2026-12-23T12:00:00.000Z";
const due = Date.parse(deadline);
const owed = { id: "obl:page:1", kind: "page-acknowledgement" };

it.each([
	[
		"satisfied after its deadline",
		{ satisfied: true, deadline },
		due + 1,
		"satisfied",
	],
	["unsatisfied without a deadline", { satisfied: false }, due, "pending"],
	[
		"unsatisfied before its deadline",
		{ satisfied: false, deadline },
		due - 1,
		"pending",
	],
	[
		"unsatisfied at its deadline",
		{ satisfied: false, deadline },
		due,
		"overdue",
	],
	[
		"unsatisfied with an unreadable deadline",
		{ satisfied: false, deadline: "soon" },
		due,
		"overdue",
	],
] as const)("%s", (_name, state, nowMs, standing) => {
	expect(obligationStanding({ ...owed, ...state }, nowMs)).toBe(standing);
});
