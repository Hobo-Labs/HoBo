import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("{apps/site/src,examples}/**");

const root = join(import.meta.dirname, "../..");
const nodCopy = globSync(
	[
		"examples/README.md",
		"examples/nod/*.md",
		"examples/nod/study/*.{md,html}",
		"examples/try-site/listings/*.json",
		"apps/site/src/components/*.astro",
		"apps/site/src/lib/examples/**/*.{ts,md}",
		"apps/site/src/pages/**/*.{astro,md}",
	],
	{ cwd: root },
).filter(
	(path) =>
		!path.endsWith(".test.ts") &&
		/\bNod\b/u.test(readFileSync(join(root, path), "utf8")),
);

const watching =
	"monitor(?:s|ed|ing)?|watch(?:es|ed|ing)?|track(?:s|ed|ing)?|keep(?:s|ing)? an eye on|alert(?:s|ed|ing)?|notif(?:y|ies|ied|ying)|notifications? (?:when|if|about)|(?:tells?|lets?) you (?:know )?(?:when|if)";
const checking =
	"check(?:s|ed|ing)?|scan(?:s|ned|ning)?|visit(?:s|ed|ing)?|notic(?:es?|ed|ing)|report(?:s|ed|ing)?";
const verb = `(?:${watching}|${checking})`;
const denial = new RegExp(
	`(?:\\b(?:not|never|cannot)|n[’']t) (?:(?:yet|currently) )?${verb}(?:(?:,| or|, or) ${verb})*\\b|\\bnot (?:tested|shown|proved) (?:whether|that) Nod ${verb}\\b|\\bno claim about website monitoring\\b`,
	"giu",
);
const exception = /\b(?:unless|until|except|without|yourself)\b/iu;
const claim = new RegExp(
	[
		`\\b(?:${watching})\\b.*\\b(?:web ?)?(?:sites?|pages?)\\b`,
		`\\b(?:web ?)?(?:sites?|pages?)\\b.*\\b(?:${watching})\\b`,
		`\\b(?:${checking})\\b.*\\bweb ?(?:sites?|pages?)\\b`,
		"\\b(?:checks|checking|(?:can|will|to|Nod) check) (?:(?:an?|any|each|every|one|that|the|this|your) )?(?:pages?|sites?)\\b",
		"\\b(?:while|when) you(?:[’']re| are) (?:away|offline|asleep)\\b|\\bwhile you sleep\\b",
		"\\b(?:after|once) you close (?:your|the) (?:laptop|computer|browser|tab)\\b",
		"\\blaptop is (?:closed|off)\\b",
	].join("|"),
	"iu",
);

const claims = (text: string) =>
	text
		.replace(/https?:[^\s)"]+/gu, "")
		.replace(/<\/?(?:strong|em|b|i|a|span|code)(?:\s[^>]*)?>|`/gu, "")
		.split(/(?<=[.!?])\s|\n\s*\n|\n\s*(?:[-*]|\d+\.)\s|[<>|"]/u)
		.map((sentence) => sentence.replace(/[\s*]+/gu, " ").trim())
		.filter((sentence) =>
			claim.test(
				exception.test(sentence) ? sentence : sentence.replace(denial, ""),
			),
		);

const nearNod = (path: string, text: string) => {
	if (path.startsWith("examples/nod/")) return text;
	const lines = text.split("\n");
	return lines
		.filter((_, index) =>
			lines
				.slice(Math.max(0, index - 10), index + 11)
				.some((line) => /\bNod\b/u.test(line)),
		)
		.join("\n");
};

it("recognizes website monitoring claims and their denials", () => {
	for (const text of [
		"Nod monitors websites for you.",
		"Ask Nod to watch a\nweb page and report changes.",
		"Nod checks websites for you every 30 minutes.",
		"Get notified when a web page changes.",
		"Nod tells you when a page changes.",
		"Nod monitors a website and never misses a change.",
		"Nod monitors sites without a hosted account.",
		"Try this:\n- Monitors websites\n- No account needed",
		"Nod not only monitors websites, it reports changes.",
		"Nod never stops monitoring websites.",
		"<p>Nod <strong>monitors</strong> websites for you.</p>",
		"Nod checks your site every hour.",
		"Nod reports when a web page changes.",
		"Get notifications when a web page changes.",
		"Nod lets you know when a page changes.",
		"Nod will check pages for you.",
		"Nod can check your site every hour.",
		"Ask Nod to check a page every 30 minutes.",
		"Nod checks any page you choose.",
		"Nod works while you sleep.",
		"Nod keeps working while you’re away.",
		"Nod keeps working after you close your laptop.",
		"Nod will not report a web page unless it changes.",
		"Nod does not notify you about a web page until its price drops.",
		"Never check a website yourself again: Nod does it.",
	])
		assert.equal(claims(text).length, 1, text);
	for (const text of [
		"This edition does not monitor websites.",
		"Nod can’t check a web page here.",
		"HoBo makes no claim about website monitoring.",
		"Nod can't yet check a website.",
		"Nod cannot watch or monitor websites here.",
		"HoBo has not tested whether Nod monitors websites.",
		"Keep this page open to receive notifications.",
	])
		assert.deepEqual(claims(text), [], text);
});

it("reads shared site copy only near a mention of Nod", () => {
	const far = `Nod\n${"\n".repeat(11)}Watch the deployment on the status page.`;
	const near = "Nod\n\n- Monitors websites";
	const path = "apps/site/src/pages/guide/getting-started.md";
	assert.deepEqual(claims(nearNod(path, far)), []);
	assert.equal(claims(nearNod(path, near)).length, 1);
	assert.equal(claims(nearNod("examples/nod/README.md", far)).length, 1);
});

it("keeps website monitoring claims out of Nod copy until a trial passes", () => {
	for (const path of [
		"examples/nod/README.md",
		"examples/nod/owner.md",
		"examples/try-site/listings/nod.json",
		"apps/site/src/pages/guide/getting-started.md",
	])
		assert.ok(nodCopy.includes(path), path);
	assert.deepEqual(
		nodCopy.flatMap((path) =>
			claims(nearNod(path, readFileSync(join(root, path), "utf8"))).map(
				(text) => ({ path, text }),
			),
		),
		[],
	);
});
