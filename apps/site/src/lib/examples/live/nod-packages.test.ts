import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	isNodPackage,
	listNodPackages,
	nodPackageRestorer,
} from "./nod-packages.js";

const name = "nod-0123456789abcdef.tgz";
const bytes = Buffer.from("the packed app");
const gitHashObject = "34c7e3e50293a5db884a1d278a2a88ebb81f5dbd";
let root = "";
let built = "";
let downloaded = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "hobo-nod-packages-"));
	built = join(root, "built/nod");
	downloaded = join(root, "downloaded/nod");
	mkdirSync(built, { recursive: true });
	mkdirSync(downloaded, { recursive: true });
	writeFileSync(join(built, name), bytes);
	const list = listNodPackages([join(built, name)]);
	writeFileSync(join(downloaded, list.name), list.contents);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("leaves out Nod's packages and nothing else", () => {
	expect(
		[
			`dist/examples/browser/nod/${name}`,
			"dist/examples/browser/nod/app.json",
			"dist/examples/browser/busybox.tgz",
		].filter(isNodPackage),
	).toEqual([`dist/examples/browser/nod/${name}`]);
});

it("fetches a left-out package once, by its git blob id, for requests that overlap", async () => {
	const requested: string[] = [];
	const restore = nodPackageRestorer(downloaded, async (url) => {
		requested.push(String(url));
		return new Response(bytes);
	});
	const file = join(downloaded, name);
	await Promise.all([restore(file), restore(file)]);
	await restore(file);
	expect(requested).toEqual([
		`https://api.github.com/repos/Hobo-Labs/HoBo/git/blobs/${gitHashObject}`,
	]);
	expect(readFileSync(file)).toEqual(bytes);
});

it("keeps nothing that fails its digest, and tries again on the next request", async () => {
	const answers = ["changed on the way", bytes];
	const restore = nodPackageRestorer(
		downloaded,
		async () => new Response(answers.shift()),
	);
	const file = join(downloaded, name);
	await expect(restore(file)).rejects.toThrow(`Could not verify ${name}`);
	expect(existsSync(file)).toBe(false);
	await restore(file);
	expect(readFileSync(file)).toEqual(bytes);
});
