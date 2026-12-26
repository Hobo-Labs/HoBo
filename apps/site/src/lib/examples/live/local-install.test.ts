import { readFile } from "node:fs/promises";
import nod from "@hobo/example-nod/src/bindle.ts";
import { expect, it } from "vitest";
import {
	localInstallPage,
	nodInstallGuide,
	nodInstallPage,
} from "./local-install.js";

it("hands the Nod Bindle to the owner page on this computer", () => {
	const page = new URL(nodInstallPage);
	expect(page.origin).toBe("http://127.0.0.1:8790");
	expect(page.pathname).toBe("/operations");
	expect([...page.searchParams]).toEqual([["app", nod.name]]);
});

it("keeps an app name inside its own parameter", () => {
	const page = new URL(localInstallPage("a&next=b#c"));
	expect([...page.searchParams]).toEqual([["app", "a&next=b#c"]]);
	expect(page.hash).toBe("");
});

it("links to a section that the local guide has", async () => {
	const guide = await readFile(
		new URL("../../../../../../examples/nod/README.md", import.meta.url),
		"utf8",
	);
	const section = new URL(nodInstallGuide).hash.slice(1).replaceAll("-", " ");
	expect(guide.toLowerCase()).toContain(`\n## ${section}\n`);
});
