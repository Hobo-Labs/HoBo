import { describe, expect, it } from "vitest";

import { missingNodHostCapabilities } from "../src/nod-host.js";

const dedicatedHost = [
	"single-owner-host",
	"docker-engine-25+",
	"docker-api-1.44+",
	"compose-v2",
	"openssl",
	"private-network",
	"restricted-runtime",
	"durable-storage",
	"workspace-firewall",
];

describe("Nod host compatibility", () => {
	it("requires a matching native Linux bundle and either SHA-256 tool", () => {
		for (const architecture of ["amd64", "arm64"] as const) {
			const platform = `linux/${architecture}`;
			const host = new Set([...dedicatedHost, platform]);
			expect(missingNodHostCapabilities(host, architecture)).toEqual([
				"sha256sum-or-shasum",
			]);
			for (const tool of ["sha256sum", "shasum"]) {
				host.add(tool);
				expect(missingNodHostCapabilities(host, architecture)).toEqual([]);
				host.delete(tool);
			}
		}
	});

	it("rejects mismatched, non-Linux and contradictory observations", () => {
		const host = new Set([...dedicatedHost, "sha256sum", "windows/amd64"]);
		expect(missingNodHostCapabilities(host, "amd64")).toEqual(["linux/amd64"]);
		host.delete("windows/amd64");
		host.add("linux/arm64");
		expect(missingNodHostCapabilities(host, "amd64")).toEqual(["linux/amd64"]);
		host.add("linux/amd64");
		expect(missingNodHostCapabilities(host, "amd64")).toEqual([
			"single-native-platform",
		]);
	});

	it("reports each missing requirement even when every other check passes", () => {
		for (const capability of dedicatedHost) {
			const host = new Set([...dedicatedHost, "linux/amd64", "sha256sum"]);
			host.delete(capability);
			expect(missingNodHostCapabilities(host, "amd64")).toEqual([capability]);
		}
	});

	it("refuses a function runtime even with a private network and durable storage", () => {
		const host = new Set([
			"managed-http-runtime",
			"private-network",
			"durable-storage",
		]);
		expect(missingNodHostCapabilities(host, "amd64")).toEqual([
			"single-owner-host",
			"docker-engine-25+",
			"docker-api-1.44+",
			"compose-v2",
			"openssl",
			"restricted-runtime",
			"workspace-firewall",
			"linux/amd64",
			"sha256sum-or-shasum",
		]);
	});
});
