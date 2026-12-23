import { describe, expect, it } from "vitest";

import { decideDispatch } from "../../src/dispatcher.js";
import pact from "../pacts/dispatch_decision.pact.json" with { type: "json" };

describe("dispatch decision boundary consumer", () => {
	it.each(pact.interactions)("$description", ({ request, response }) => {
		expect(request.operation).toBe(decideDispatch.name);

		const decision = decideDispatch(request.input);

		expect(decision).toMatchObject(response);
		expect("dispatchEvent" in decision).toBe("dispatchEvent" in response);
	});
});
