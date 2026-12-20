import { expectTypeOf, it } from "vitest";
import {
	type DeploymentMode,
	type DeploymentRecord,
	unhandledDeploymentMode,
} from "../src/deployment-records.js";

it("names every deployment writer as a record mode", () => {
	expectTypeOf<DeploymentMode>().toEqualTypeOf<
		"yard" | "local" | "promotion"
	>();
});

it("refuses a view whose switch leaves a writer out", () => {
	function withoutPromotions(record: DeploymentRecord): string {
		switch (record.mode) {
			case "yard":
			case "local":
				return record.key;
			default:
				// @ts-expect-error
				return unhandledDeploymentMode(record);
		}
	}
	function everyWriter(record: DeploymentRecord): string {
		switch (record.mode) {
			case "yard":
			case "local":
			case "promotion":
				return record.key;
			default:
				return unhandledDeploymentMode(record);
		}
	}
	expectTypeOf(withoutPromotions).returns.toBeString();
	expectTypeOf(everyWriter).returns.toBeString();
});
