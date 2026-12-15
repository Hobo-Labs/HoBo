import { describe, expect, it } from "vitest";

import { nodBuildPlan, verifyNodBuildImage } from "../src/nod-build.js";
import {
	missingNodHostCapabilities,
	nodServerRequirements,
} from "../src/nod-host.js";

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

describe("Nod source build", () => {
	const { sourceRevision: revision } = nodServerRequirements();
	const id = `sha256:${"a2".repeat(32)}`;
	const revisionLabel = "org.opencontainers.image.revision";
	const inspect = {
		Id: id,
		Os: "linux",
		Architecture: "amd64",
		Config: { Labels: { [revisionLabel]: revision } },
		RepoTags: [`nod-server:${revision}`],
	};

	it("checks every combination of digest, OS, CPU, revision and service tag", () => {
		for (const service of ["server", "browser", "workspace"] as const) {
			for (let faults = 0; faults < 32; faults++) {
				const alternative = service === "workspace" ? "server" : "workspace";
				const observed = {
					Id: faults & 1 ? id.slice(0, -1) : id,
					Os: faults & 2 ? "windows" : "linux",
					Architecture: faults & 4 ? "arm64" : "amd64",
					Config: {
						Labels: {
							[revisionLabel]: faults & 8 ? revision.slice(0, 12) : revision,
						},
					},
					RepoTags: [
						"other:local",
						`nod-${faults & 16 ? alternative : service}:${revision}`,
					],
				};
				if (faults === 0) {
					expect(verifyNodBuildImage(service, observed)).toBe(id);
				} else {
					expect(() => verifyNodBuildImage(service, observed)).toThrow(
						/Nod image/,
					);
				}
			}
		}
	});

	it("refuses malformed inspect results without disclosing Docker configuration", () => {
		const marker = "PRIVATE_DOCKER_CONFIGURATION";
		for (const malformed of [
			null,
			[inspect],
			Object.create(inspect),
			{ ...inspect, Id: [id] },
			{ ...inspect, Id: id.toUpperCase() },
			{ ...inspect, Config: { Env: [marker], Labels: null } },
			{ ...inspect, Config: { Labels: Object.create(inspect.Config.Labels) } },
			{ ...inspect, RepoTags: inspect.RepoTags[0] },
			{ ...inspect, RepoTags: [...inspect.RepoTags, 42] },
			{ ...inspect, RepoTags: [`nod-server:${revision}-other`] },
		]) {
			expect(() => verifyNodBuildImage("server", malformed)).toThrow(
				/^Nod image identity does not match the pinned Linux amd64 build\.$/,
			);
		}
	});

	it("keeps each build and its verification independent of previous callers", () => {
		const plan = nodBuildPlan();
		const original = nodBuildPlan();
		const image = plan.images.find(
			(candidate) => candidate.service === "server",
		);
		if (!image) throw new Error("Missing server image");
		image.tag = "local:other";
		plan.model.id = id;
		plan.files[image.dockerfile] = "changed";
		expect(nodBuildPlan()).toEqual(original);
		expect(verifyNodBuildImage("server", inspect)).toBe(id);
	});
});
