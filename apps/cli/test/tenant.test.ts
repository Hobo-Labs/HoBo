import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveTenant } from "../src/identity-command.js";
import { localOperatorAuth } from "../src/mcp-stdio.js";
import { claimOwnerScope } from "../src/one-time-action-store-file.js";
import { readTenant } from "../src/tenant.js";

describe("the tenant in HOBO_TENANT", () => {
	it.each([
		{ value: undefined, tenant: undefined },
		{ value: "", tenant: undefined },
		{ value: "  ", tenant: undefined },
		{ value: "acme", tenant: "acme" },
		{ value: " acme\n", tenant: "acme" },
	])("reads $value as $tenant", ({ value, tenant }) => {
		expect(readTenant({ HOBO_TENANT: value })).toBe(tenant);
		expect(readTenant({ HOBO_MCP_TENANT: value }, "HOBO_MCP_TENANT")).toBe(
			tenant,
		);
	});

	it.each([
		{ value: " acme ", tenant: "acme" },
		{ value: " ", tenant: undefined },
	])("is the same for every reader: %o", ({ value, tenant }) => {
		const env = { HOBO_TENANT: value };
		expect({
			identity: resolveTenant(
				join(tmpdir(), "hobo-no-profile"),
				undefined,
				env,
			),
			claims: claimOwnerScope("shop", env, 0).tenant,
			mcp: localOperatorAuth(env).tenant,
		}).toEqual({
			identity: tenant ?? "local",
			claims: tenant ?? "default",
			mcp: tenant ?? "local",
		});
	});
});
