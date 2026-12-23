import { it } from "vitest";
import { assertWholeSweepLinear } from "./whole-sweep.js";

it("redactText grows linearly on the first half of the whole sweep", {
	timeout: 600_000,
}, () => {
	assertWholeSweepLinear({ index: 0, count: 2 });
});
