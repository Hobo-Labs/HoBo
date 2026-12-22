import { create } from "@bufbuild/protobuf";
import {
	SubscriptionKind as Kind,
	SelectionStrategy,
	SubscriptionRecordSchema,
} from "@hobo/cd-core";
import packagesPact from "@hobo/cd-core/contracts/sources.packages.pact.json" with {
	type: "json",
};
import {
	clock,
	context,
	type SubscriptionInit,
	signal,
} from "@hobo/cd-core/testing/sources";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { createPackageRegistryDriver } from "../src/sources.js";

type PactBody = Readonly<{
	content: string;
	contentType: string;
	encoded: string | boolean;
}>;
type HttpInteraction = Readonly<{
	description: string;
	providerStates: readonly Readonly<{ name: string }>[];
	request: Readonly<{
		method: string;
		path: string;
		query?: string;
		headers: Readonly<Record<string, string>>;
		body?: PactBody;
	}>;
	response: Readonly<{
		status: number;
		headers: Readonly<Record<string, string>>;
		body?: PactBody;
	}>;
}>;

function decodeBody(body: PactBody | undefined): string {
	if (!body) return "";
	return body.encoded === "base64"
		? Buffer.from(body.content, "base64").toString("latin1")
		: body.content;
}

function urlOf(item: HttpInteraction): string {
	const origin =
		item.providerStates
			.find((state) => state.name.startsWith("origin "))
			?.name.slice(7) ?? "";
	return `${origin}${item.request.path}${item.request.query ? `?${item.request.query}` : ""}`;
}

function contracted(
	interactions: readonly HttpInteraction[],
	states: readonly string[] = [],
) {
	const seen = new Set<string>();
	const unmatched: TransportRequest[] = [];
	const http: HttpTransport = async (request) => {
		const found = interactions.find(
			(item) =>
				states.every(
					(state) =>
						item.providerStates.some((candidate) => candidate.name === state) ||
						!item.providerStates.some((candidate) =>
							candidate.name.startsWith(state.split(" ")[0] ?? ""),
						),
				) &&
				urlOf(item) === request.url &&
				item.request.method === request.method &&
				Object.entries(item.request.headers).every(
					([key, value]) => request.headers[key] === value,
				) &&
				(item.request.body === undefined ||
					decodeBody(item.request.body) === request.body),
		);
		if (!found) {
			unmatched.push(request);
			return { status: 599, headers: {}, body: "" };
		}
		seen.add(found.description);
		return {
			status: found.response.status,
			headers: found.response.headers,
			body: decodeBody(found.response.body),
		};
	};
	return { http, seen, unmatched };
}

function sub(init: SubscriptionInit) {
	return create(SubscriptionRecordSchema, init);
}

describe("package registry contract (sources.packages.pact.json)", () => {
	it("reads every ecosystem's metadata and package bytes as contracted", async () => {
		const pact = contracted(packagesPact.interactions);
		const driver = createPackageRegistryDriver({ http: pact.http });
		const ctx = context(clock().now);
		const cases = [
			["npm", "@acme/web"],
			["pypi", "acme-web"],
			["cargo", "acme-web"],
			["rubygems", "acme-web"],
			["nuget", "Acme.Web"],
			["maven", "com.acme:web"],
		] as const;
		for (const [ecosystem, locator] of cases) {
			const outcome = await driver.discover(
				{
					source: "pkgs",
					subscription: sub({
						name: "pkg",
						kind: Kind.PACKAGE_REGISTRY,
						ecosystem,
						locator,
						selection: SelectionStrategy.SEMVER,
					}),
					signal,
				},
				ctx,
			);
			if (!outcome.ok)
				throw new Error(`${ecosystem}: ${JSON.stringify(outcome.reasons)}`);
			expect(outcome.value.artifacts.length, ecosystem).toBeGreaterThan(0);
		}
		expect(pact.unmatched).toEqual([]);
		expect([...pact.seen].sort()).toEqual(
			packagesPact.interactions.map((item) => item.description).sort(),
		);
	});
});
