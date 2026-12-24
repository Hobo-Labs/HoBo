import { expect, it } from "vitest";
import { createDaprHoboRuntimeHost } from "../src/index.js";

const serve = (
	privateComponents: Parameters<
		NonNullable<ReturnType<typeof createDaprHoboRuntimeHost>["servePrivate"]>
	>[0]["privateComponents"],
) =>
	createDaprHoboRuntimeHost({ env: {} }).servePrivate?.({
		hoboHome: "/tmp/hobo",
		projectDir: "/tmp/project",
		privateComponents,
	});

it("serves every component that has a handler", async () => {
	const handler = () => new Response("ok");
	const served = await serve([
		{ resourceName: "orders", projectDir: "/tmp/project", handler },
	]);
	expect(served?.handlers.get("orders")).toBe(handler);
	expect(served?.isolation.privateSandboxes).toBe(1);
});

it("names a component without a handler instead of skipping it", async () => {
	await expect(
		serve([
			{
				resourceName: "orders",
				projectDir: "/tmp/project",
				handler: () => new Response("ok"),
			},
			{ resourceName: "billing", projectDir: "/tmp/project" },
		]),
	).rejects.toThrow(/billing: it has no handler/u);
});
