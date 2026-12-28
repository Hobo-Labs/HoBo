import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ciProjectDir } from "@hobo/ci/core";
import app from "@hobo/ci/package.json" with { type: "json" };
import relay, { relayConfig as baseConfig } from "@hobo/ci/project";
import { expect, it } from "vitest";
import cli from "../package.json" with { type: "json" };
import configuredRelay, { relayConfig } from "../src/config/relay.js";
import { forwardedArgs } from "../src/forwarded-args.js";

it("targets the parent CI project from the installed CLI", () => {
	expect(forwardedArgs("ci", ["plan"], ciProjectDir)).toEqual([
		"ci",
		"plan",
		"--project",
		dirname(fileURLToPath(import.meta.resolve("@hobo/ci/package.json"))),
	]);
});

it("adds the provider fields without changing the application graph", () => {
	expect(configuredRelay).toBe(relay);
	expect(baseConfig.fields).not.toHaveProperty("HOBO_CI_GITHUB_APP_ID");
	expect(relayConfig.fields).toHaveProperty("HOBO_CI_GITHUB_APP_ID");
	expect(relayConfig.fields).toHaveProperty("HOBO_CI_GITHUB_APP_PRIVATE_KEY");
	expect(relayConfig.fields).toMatchObject(baseConfig.fields);
});

it("binds the executable to the application without a reverse dependency", () => {
	expect(cli.bin["hobo-ci"]).toBe("./dist/cli.js");
	expect(cli.dependencies).toHaveProperty(app.name);
	expect(app.dependencies).not.toHaveProperty(cli.name);
});
