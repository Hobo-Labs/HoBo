import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";

const root = join(import.meta.dirname, "../..");
const nodCopy = globSync(
	[
		"examples/README.md",
		"examples/nod/*.md",
		"examples/nod/study/*.{md,html}",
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
	"monitor(?:s|ed|ing)?|watch(?:es|ed|ing)?|track(?:s|ed|ing)?|keep(?:s|ing)? an eye on|alert(?:s|ed|ing)?|notif(?:y|ies|ied|ying|ications?)|(?:tells?|lets?) you (?:know )?(?:when|if)";
const checking =
	"check(?:s|ed|ing)?|scan(?:s|ned|ning)?|visit(?:s|ed|ing)?|notic(?:es?|ed|ing)|report(?:s|ed|ing)?";
const denial = new RegExp(
	`(?:\\b(?:not|never|cannot)|n[’']t) (?:${watching}|${checking})\\b|\\bno claim about website monitoring\\b`,
	"giu",
);
const claim = new RegExp(
	[
		`\\b(?:${watching})\\b.*\\b(?:web ?)?(?:sites?|pages?)\\b`,
		`\\b(?:web ?)?(?:sites?|pages?)\\b.*\\b(?:${watching})\\b`,
		`\\b(?:${checking})\\b.*\\bweb ?(?:sites?|pages?)\\b`,
		"\\b(?:checks|will check) (?:(?:a|the|your) )?(?:pages?|sites?)\\b",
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
		.filter((sentence) => claim.test(sentence.replace(denial, "")));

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
		"Nod works while you sleep.",
		"Nod keeps working while you’re away.",
		"Nod keeps working after you close your laptop.",
	])
		assert.equal(claims(text).length, 1, text);
	for (const text of [
		"This edition does not monitor websites.",
		"Nod can’t check a web page here.",
		"HoBo makes no claim about website monitoring.",
	])
		assert.deepEqual(claims(text), [], text);
});

it("keeps website monitoring claims out of Nod copy until a trial passes", () => {
	for (const path of [
		"examples/nod/README.md",
		"examples/nod/owner.md",
		"apps/site/src/components/ExamplesGuide.astro",
		"apps/site/src/pages/guide/getting-started.md",
	])
		assert.ok(nodCopy.includes(path), path);
	assert.deepEqual(
		nodCopy.flatMap((path) =>
			claims(readFileSync(join(root, path), "utf8")).map((text) => ({
				path,
				text,
			})),
		),
		[],
	);
});
