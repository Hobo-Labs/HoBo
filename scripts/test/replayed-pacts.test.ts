import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reportLeftovers } from "../checks/ledger-findings.mts";
import {
	type PactLedger,
	pactReplayFindings,
	type Tree,
	unreplayedPacts,
} from "../checks/replayed-pacts.mts";

const PACT = "packages/app/contracts/api.pact.json";
const TEST = "packages/app/test/api.test.ts";
const recorded = JSON.stringify({
	consumer: { name: "AppClient" },
	provider: { name: "AppApi" },
	interactions: [{ description: "reads" }],
});
type Contents = Readonly<Record<string, string>>;
const EMPTY: PactLedger = { consumerOnly: {}, unreplayed: [] };

function tree(contents: Contents): Tree {
	const all = new Map(
		Object.entries({
			"packages/app/package.json": "{}",
			"packages/other/package.json": "{}",
			[PACT]: recorded,
			...contents,
		}),
	);
	return { files: [...all.keys()], read: (file) => all.get(file) ?? "" };
}

const load =
	'JSON.parse(readFileSync(join(here, "../contracts/api.pact.json")))';

describe("committed pacts and the tests that replay them", () => {
	const replays = {
		"a JSON import": {
			[TEST]:
				'import pact from "../contracts/api.pact.json"; it.each(pact.interactions)("x", run);',
		},
		"a file read into a variable": {
			[TEST]: `const pact = ${load}; const { interactions } = pact;`,
		},
		"a path held in a variable": {
			[TEST]:
				'const file = join(here, "api.pact.json"); const pact = read(file); pact.interactions.map(run);',
		},
		"a mock provider": {
			[TEST]: `const mock = createMockProviderFromPact(${load});`,
		},
		"a helper module that fills in the name": {
			[TEST]: 'import { world } from "./support/world.js"; world("api");',
			"packages/app/test/support/world.ts":
				"export const world = (name: string) => pactBackedTransport(read(`../contracts/${name}.pact.json`));",
		},
		"a directory loader that picks the provider": {
			[TEST]:
				'const pact = pick(await loadPactDirectory(dir), "AppApi"); verifyPact(pact, stub);',
		},
		"a listing of the directory": {
			[TEST]:
				'for (const file of readdirSync(dir).filter((name) => name.endsWith(".pact.json"))) run(read(file).interactions);',
		},
		"a test in another package that names the folder": {
			"packages/other/test/api.test.ts":
				'const load = (name: string) => read(repoPath(`packages/app/contracts/${name}`)); load("api.pact.json").interactions.map(run);',
		},
	};
	for (const [form, contents] of Object.entries<Contents>(replays))
		it(`accepts ${form}`, () => {
			assert.deepEqual(unreplayedPacts(tree(contents)), []);
		});

	const planted = {
		"no test at all": {},
		"a comment": {
			[TEST]:
				"// replays ../contracts/api.pact.json\nother.interactions.map(run);",
		},
		"a test title and an assertion": {
			[TEST]:
				'it("api.pact.json", () => { expect(files).toContain("api.pact.json"); other.interactions.map(run); });',
		},
		"a table that lists it": {
			[TEST]:
				'const row = "| app | contracts/api.pact.json | verified |"; other.interactions.map(run);',
		},
		"an existence check through a variable": {
			[TEST]:
				'const file = "../contracts/api.pact.json"; expect(existsSync(file)).toBe(true); other.interactions.map(run);',
		},
		"a check of the participants only": {
			[TEST]: `const pact = ${load}; expect(pact.provider.name).toBe("AppApi");`,
		},
		"a count of the interactions only": {
			[TEST]: `const pact = ${load}; expect(pact.interactions.length).toBeGreaterThan(0);`,
		},
		"a load beside another object's messages": {
			[TEST]: `const pact = ${load}; expect(chat.messages).toEqual([]);`,
		},
		"a script no test imports": {
			"packages/app/scripts/api.ts": `${load}.interactions.map(run);`,
		},
		"a directory loader that picks another provider": {
			[TEST]:
				'verifyPact(pick(await loadPactDirectory(dir), "OtherApi"), stub);',
		},
		"another package's pact of the same name": {
			"packages/other/test/api.test.ts": `${load}.interactions.map(run);`,
			"packages/other/contracts/api.pact.json": recorded,
		},
	};
	for (const [form, contents] of Object.entries<Contents>(planted))
		it(`refuses ${form}`, () => {
			assert.deepEqual(
				pactReplayFindings(tree(contents), EMPTY, EMPTY).refused,
				[`${PACT}: no test replays its interactions`],
			);
		});

	it("refuses a replayed pact that records nothing", () => {
		const contents = {
			[PACT]: JSON.stringify({ interactions: [] }),
			[TEST]: `${load}.interactions.map(run);`,
		};
		assert.deepEqual(unreplayedPacts(tree(contents)), [PACT]);
	});
});

describe("the pact ledger", () => {
	const CLEAN = { refused: [], leftover: [] };
	const replayed = { [TEST]: `${load}.interactions.map(run);` };
	const listed: PactLedger = { consumerOnly: {}, unreplayed: [PACT] };
	const excused: PactLedger = {
		consumerOnly: { [PACT]: "the vendor serves it" },
		unreplayed: [],
	};

	it("accepts a listed or excused pact", () => {
		assert.deepEqual(pactReplayFindings(tree({}), listed, listed), CLEAN);
		assert.deepEqual(pactReplayFindings(tree({}), excused, EMPTY), CLEAN);
	});

	it("reports entries whose pact is replayed or gone without refusing them", () => {
		const replayedEntry = {
			refused: [],
			leftover: [`${PACT}: a test replays it; remove its entry`],
		};
		assert.deepEqual(
			pactReplayFindings(tree(replayed), listed, listed),
			replayedEntry,
		);
		assert.deepEqual(
			pactReplayFindings(tree(replayed), excused, EMPTY),
			replayedEntry,
		);
		const gone = { consumerOnly: {}, unreplayed: ["old.pact.json"] };
		assert.deepEqual(pactReplayFindings(tree(replayed), gone, gone), {
			refused: [],
			leftover: ["old.pact.json: the file is gone; remove its entry"],
		});
	});

	it("still refuses an unlisted pact beside a leftover entry", () => {
		const gone = { consumerOnly: {}, unreplayed: ["old.pact.json"] };
		assert.deepEqual(pactReplayFindings(tree({}), gone, gone), {
			refused: [`${PACT}: no test replays its interactions`],
			leftover: ["old.pact.json: the file is gone; remove its entry"],
		});
	});

	it("refuses a blank reason and a pact in both lists", () => {
		assert.deepEqual(
			pactReplayFindings(
				tree({}),
				{ consumerOnly: { [PACT]: " " }, unreplayed: [PACT] },
				listed,
			).refused,
			[`${PACT}: give the reason`, `${PACT}: listed twice`],
		);
	});

	it("only lets the unreplayed list shrink", () => {
		assert.deepEqual(pactReplayFindings(tree({}), listed, EMPTY).refused, [
			`${PACT}: the unreplayed list only shrinks; replay the pact`,
		]);
		assert.deepEqual(
			pactReplayFindings(tree({}), listed, {
				consumerOnly: {},
				unreplayed: ["packages/old/contracts/api.pact.json"],
			}),
			CLEAN,
		);
		assert.deepEqual(pactReplayFindings(tree({}), listed, undefined), CLEAN);
	});

	it("warns about a leftover entry", () => {
		const lines: string[] = [];
		const write = (line: string) => lines.push(line);
		reportLeftovers("ledger.json", ["gone.pact.json"], true, write);
		reportLeftovers("ledger.json", ["gone.pact.json"], false, write);
		assert.deepEqual(lines, [
			"::warning title=Leftover exception::ledger.json: gone.pact.json",
			"warning: ledger.json: gone.pact.json",
		]);
	});
});
