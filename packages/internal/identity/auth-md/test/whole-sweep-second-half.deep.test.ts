import { it } from "vitest";
import { assertWholeSweepLinear } from "./whole-sweep.js";

it("redactText grows linearly on the second half of the whole sweep", {
	timeout: 600_000,
}, () => {
	assertWholeSweepLinear({ index: 1, count: 2 });
});
