import { localCredentials } from "@hobo/example-nod/src/credentials.ts";
import type { CatalogApp } from "@hobo/example-try-site/app-catalog.ts";
import { describe, expect, it } from "vitest";

import { GET } from "../../pages/examples/index.json.js";
import { splitListings } from "./app-listings.js";
import { nodRevision } from "./browser/nod/data-path.js";
import { apps as runnable } from "./live/types.js";

const read = async () => {
	const response = await GET({} as never);
	expect(response.headers.get("content-type")).toContain("application/json");
	return response.text();
};
const parse = (text: string) =>
	JSON.parse(text) as {
		schemaVersion: string;
		apps: (CatalogApp & { example?: { sourcePath: string } })[];
	};

describe("Examples catalog endpoint", () => {
	it("publishes the same versioned bytes each time", async () => {
		const text = await read();
		expect(await read()).toBe(text);
		expect(parse(text).schemaVersion).toBe("hobo.app-catalog/v1");
	}, 60_000);

	it("lists every app the page can run, with the source it builds", async () => {
		const { apps } = parse(await read());
		expect(splitListings(apps).runnable.map(({ anchor }) => anchor)).toEqual([
			...runnable,
		]);
		expect(
			apps.flatMap(({ example }) => (example ? [example.sourcePath] : [])),
		).toEqual(["examples/try-site/apps/hello-world/app.ts"]);
	}, 60_000);

	it("describes the Nod that HoBo installs", async () => {
		const nod = parse(await read()).apps.find(({ id }) => id === "nod");
		expect(nod?.upstream?.revision).toBe(nodRevision);
		expect(nod?.credentials.map(({ reference }) => reference).sort()).toEqual(
			Object.keys(localCredentials.secrets)
				.map((name) => `owner://${name}`)
				.sort(),
		);
	}, 60_000);
});
