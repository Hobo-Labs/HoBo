import { capabilityEnforcementSuite } from "@hobo/testing-conformance";
import { describe } from "vitest";
import { createCapabilityLinkTable } from "../../src/capability/link-table.js";

describe("@hobo/runtime-local capability enforcement", () => {
	capabilityEnforcementSuite((options) =>
		createCapabilityLinkTable(options ?? {}),
	);
});
