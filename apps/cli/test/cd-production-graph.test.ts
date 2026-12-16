import { beforeEach, it } from "vitest";
import {
	type PreparedReview,
	prepareReview,
} from "./support/cd-controller-review.js";

let reviewed: PreparedReview;
let first: Awaited<ReturnType<PreparedReview["dispatchFirst"]>>;

beforeEach(async (context) => {
	reviewed = await prepareReview(true, context);
});
beforeEach(async () => {
	first = await reviewed.dispatchFirst();
}, 30_000);

it("executes an approved graph only after each dependency soaks and each target passes its writer gate", async () => {
	await reviewed.advance(first);
	await reviewed.assertStale();
});
