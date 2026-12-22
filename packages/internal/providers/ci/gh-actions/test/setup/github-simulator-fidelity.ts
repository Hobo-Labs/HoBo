import { afterEach } from "vitest";
import { takeUnreportedFidelityViolations } from "../../src/testing/github-simulator/simulator.js";

afterEach(() => {
	const violations = takeUnreportedFidelityViolations();
	if (violations.length > 0)
		throw new Error(
			`a GitHub simulator in this test was asked for or answered something github-simulator-rest.pact.json does not record: ${violations
				.map(
					(violation) =>
						`${violation.method} ${violation.path}: ${violation.detail}`,
				)
				.join("; ")}`,
		);
});
