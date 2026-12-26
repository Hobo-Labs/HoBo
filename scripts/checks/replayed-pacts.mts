import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import type * as ts from "tsrs/ast";
import {
	isBinaryExpression,
	isBindingElement,
	isCallExpression,
	isIdentifier,
	isLiteralTypeNode,
	isNewExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isStatement,
	isStringLiteralLikeNode,
	isTemplateExpression,
	isVariableDeclaration,
} from "tsrs/ast/is";
import { withSourceFile } from "../lib/test-import-specifiers.mts";
import { gitLsFiles } from "../lib/unit-test-selection.ts";
import type { LedgerFindings } from "./ledger-findings.mts";

export type Tree = Readonly<{
	files: readonly string[];
	read: (file: string) => string;
}>;

export type PactLedger = Readonly<{
	consumerOnly: Readonly<Record<string, string>>;
	unreplayed: readonly string[];
}>;

type Pact = Readonly<{
	file: string;
	root: string;
	stem: string;
	participants: readonly string[];
	recorded: number;
	recordedUnder: string;
}>;

type Evidence = Readonly<{
	loads: readonly string[];
	texts: ReadonlySet<string>;
	fillsTemplate: boolean;
	listsDirectory: boolean;
	loadsDirectory: boolean;
	uses: ReadonlySet<string>;
}>;

export const PACT_LEDGER = "scripts/checks/replayed-pacts.json";
const PACT = ".pact.json";
const DIRECTORY_LOADER = "loadPactDirectory";
const FIXTURES = "scripts/test/fixtures/";
const TEST_FILE = /\.(?:test|spec|steps)\.[cm]?tsx?$/u;
const LIBRARY_SOURCE = /\/src\/(?!testing\/)/u;
const RELATIVE_IMPORT =
	/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/gu;
const REPLAY_HELPER = "a replay helper";
const REPLAY_FUNCTION =
	/^(?:pactBackedTransport|createPactFetch|createMockProviderFromPact|runPact(?:ChaosMatrix|Scenario)|verifyPact\w*|replayPact\w*)$/u;
const MENTIONING_CALL =
	/^(?:describe|expect|it|test|suite|existsSync|access|accessSync|includes|indexOf|startsWith|endsWith|has|match|replace|replaceAll|log|Error|to[A-Z]\w*)$/u;

function calledName({
	expression,
}: ts.CallExpression | ts.NewExpression): string {
	if (isPropertyAccessExpression(expression)) return expression.name.text;
	return isIdentifier(expression) ? expression.text : "";
}

function usesOf(name: ts.Identifier, source: ts.SourceFile): ts.Node[] {
	const uses: ts.Node[] = [];
	const visit = (node: ts.Node): void => {
		if (isIdentifier(node) && node.text === name.text && node.pos !== name.pos)
			uses.push(node);
		node.forEachChild(visit);
	};
	visit(source);
	return uses;
}

function onlyMentions(node: ts.Node, source: ts.SourceFile): boolean {
	const { parent } = node;
	if (parent === undefined || isStatement(parent)) return false;
	if (isBinaryExpression(parent) || isLiteralTypeNode(parent)) return true;
	if (isPropertyAssignment(parent) && parent.name.pos === node.pos) return true;
	if (isCallExpression(parent) || isNewExpression(parent))
		return MENTIONING_CALL.test(calledName(parent));
	if (isVariableDeclaration(parent) && isIdentifier(parent.name))
		return usesOf(parent.name, source).every((use) =>
			onlyMentions(use, source),
		);
	return onlyMentions(parent, source);
}

function usedName(node: ts.Node, source: ts.SourceFile): string | undefined {
	if (isCallExpression(node))
		return REPLAY_FUNCTION.test(calledName(node)) ? REPLAY_HELPER : undefined;
	if (isBindingElement(node))
		return (node.propertyName ?? node.name)?.getText(source);
	if (!isPropertyAccessExpression(node)) return undefined;
	const counted =
		isPropertyAccessExpression(node.parent) &&
		node.parent.name.text === "length";
	return counted ? undefined : node.name.text;
}

function evidenceIn(file: string, text: string): Evidence {
	return withSourceFile(text, file, (source) => collectEvidence(file, source));
}

function collectEvidence(file: string, source: ts.SourceFile): Evidence {
	const loads: string[] = [];
	const texts = new Set<string>();
	const calls = new Set<string>();
	let fillsTemplate = false;
	const uses = new Set<string>();
	const visit = (node: ts.Node): void => {
		if (isStringLiteralLikeNode(node)) {
			texts.add(node.text);
			if (
				node.text.endsWith(PACT) &&
				!/[\s|]/u.test(node.text) &&
				!onlyMentions(node, source)
			)
				loads.push(node.text);
		}
		if (isTemplateExpression(node)) {
			texts.add(node.head.text);
			const tail = node.templateSpans.at(-1)?.literal.text ?? "";
			if (tail.endsWith(PACT) && !onlyMentions(node, source)) {
				if (tail === PACT) fillsTemplate = true;
				else loads.push(tail);
			}
		}
		if (isCallExpression(node)) calls.add(calledName(node));
		const used = usedName(node, source);
		if (used !== undefined) uses.add(used);
		node.forEachChild(visit);
	};
	visit(source);
	return {
		loads,
		texts,
		fillsTemplate,
		listsDirectory:
			texts.has(PACT) &&
			(calls.has("readdir") || calls.has("readdirSync")) &&
			!LIBRARY_SOURCE.test(file),
		loadsDirectory: calls.has(DIRECTORY_LOADER),
		uses,
	};
}

function memoized<T>(compute: (file: string) => T): (file: string) => T {
	const known = new Map<string, T>();
	return (file) => {
		const value = known.get(file) ?? compute(file);
		known.set(file, value);
		return value;
	};
}

function committedPacts(
	{ files, read }: Tree,
	rootOf: (file: string) => string,
): Pact[] {
	return files
		.filter((file) => file.endsWith(PACT) && !file.startsWith(FIXTURES))
		.map((file) => {
			const document = JSON.parse(read(file));
			const recordedUnder = document.interactions ? "interactions" : "messages";
			return {
				file,
				root: rootOf(file),
				stem: posix.basename(file, PACT),
				participants: [document.provider?.name, document.consumer?.name],
				recorded: (document.interactions ?? document.messages ?? []).length,
				recordedUnder,
			};
		});
}

function loadsPact(
	{ file, root, stem, participants }: Pact,
	carrier: string,
	carrierRoot: string,
	evidence: Evidence,
	names: ReadonlySet<string>,
): boolean {
	const folder = posix.dirname(file);
	const near =
		root === carrierRoot ||
		evidence.texts.has(folder) ||
		evidence.texts.has(`${folder}/`);
	return (
		evidence.loads.some(
			(load) =>
				posix.join(posix.dirname(carrier), load) === file ||
				load.endsWith(file) ||
				(posix.basename(load) === `${stem}${PACT}` &&
					(near || load.startsWith("@"))),
		) ||
		(near &&
			((evidence.fillsTemplate && names.has(stem)) ||
				evidence.listsDirectory ||
				(evidence.loadsDirectory &&
					participants.some((name) => names.has(name)))))
	);
}

export function unreplayedPacts(tree: Tree): string[] {
	const tracked = new Set(tree.files);
	const roots = new Set(
		tree.files
			.filter((file) => posix.basename(file) === "package.json")
			.map((file) => posix.dirname(file)),
	);
	const rootOf = (file: string): string => {
		let directory = posix.dirname(file);
		while (directory !== "." && !roots.has(directory))
			directory = posix.dirname(directory);
		return directory;
	};
	const textOf = memoized(tree.read);
	const evidenceOf = memoized((file) => evidenceIn(file, textOf(file)));
	const importsOf = memoized((file) =>
		[...textOf(file).matchAll(RELATIVE_IMPORT)].flatMap(([, specifier]) => {
			const path = posix.join(posix.dirname(file), specifier ?? "");
			const stem = path.replace(/\.[cm]?[jt]sx?$/u, "");
			return ["ts", "mts", "tsx"]
				.flatMap((extension) => [
					`${stem}.${extension}`,
					`${path}/index.${extension}`,
				])
				.filter((candidate) => tracked.has(candidate));
		}),
	);
	const isCarrier = memoized((file) => {
		const text = textOf(file);
		return text.includes(PACT) || text.includes(DIRECTORY_LOADER);
	});
	const pacts = committedPacts(tree, rootOf);
	const replayed = new Set<string>();
	for (const test of tree.files.filter((file) => TEST_FILE.test(file))) {
		const reached = new Set([test]);
		for (const file of reached)
			for (const next of importsOf(file)) reached.add(next);
		const carriers = [...reached].filter(isCarrier);
		if (carriers.length === 0) continue;
		const seen = [...reached]
			.filter((file) => !LIBRARY_SOURCE.test(file) || carriers.includes(file))
			.map(evidenceOf);
		const names = new Set(seen.flatMap(({ texts }) => [...texts]));
		const used = new Set(seen.flatMap(({ uses }) => [...uses]));
		for (const carrier of carriers)
			for (const pact of pacts)
				if (
					!replayed.has(pact.file) &&
					(used.has(REPLAY_HELPER) || used.has(pact.recordedUnder)) &&
					loadsPact(pact, carrier, rootOf(carrier), evidenceOf(carrier), names)
				)
					replayed.add(pact.file);
	}
	return pacts
		.filter(({ file, recorded }) => recorded === 0 || !replayed.has(file))
		.map(({ file }) => file)
		.sort();
}

export function pactReplayFindings(
	tree: Tree,
	{ consumerOnly, unreplayed }: PactLedger,
	base: PactLedger | undefined,
): LedgerFindings {
	const missing = new Set(unreplayedPacts(tree));
	const known = new Set(unreplayed);
	const settled = (file: string) =>
		tree.files.includes(file)
			? `${file}: a test replays it; remove its entry`
			: `${file}: the file is gone; remove its entry`;
	const cleared = (base?.unreplayed ?? [])
		.filter((file) => !known.has(file))
		.map((file) => posix.basename(file));
	const added = base
		? unreplayed.filter((file) => {
				if (base.unreplayed.includes(file)) return false;
				const moved = cleared.indexOf(posix.basename(file));
				if (moved >= 0) cleared.splice(moved, 1);
				return moved < 0;
			})
		: [];
	return {
		refused: [
			...[...missing]
				.filter((file) => !known.has(file) && consumerOnly[file] === undefined)
				.map((file) => `${file}: no test replays its interactions`),
			...Object.entries(consumerOnly).flatMap(([file, reason]) => [
				...(reason.trim() === "" ? [`${file}: give the reason`] : []),
				...(known.has(file) ? [`${file}: listed twice`] : []),
			]),
			...added.map(
				(file) => `${file}: the unreplayed list only shrinks; replay the pact`,
			),
		],
		leftover: [...Object.keys(consumerOnly), ...unreplayed]
			.filter((file) => !missing.has(file))
			.map(settled),
	};
}

function ledgerAt(base: string): PactLedger | undefined {
	const git = (args: string[]) =>
		spawnSync("git", args, { encoding: "utf8", shell: false });
	const fork = git(["merge-base", base, "HEAD"]).stdout.trim();
	const { status, stdout } = git(["show", `${fork || base}:${PACT_LEDGER}`]);
	return status === 0 ? JSON.parse(stdout) : undefined;
}

export function trackedPactReplayFindings(base: string): LedgerFindings {
	return pactReplayFindings(
		{
			files: gitLsFiles(["--", ":!external"]).filter((file) =>
				existsSync(file),
			),
			read: (file) => readFileSync(file, "utf8"),
		},
		existsSync(PACT_LEDGER)
			? JSON.parse(readFileSync(PACT_LEDGER, "utf8"))
			: { consumerOnly: {}, unreplayed: [] },
		ledgerAt(base),
	);
}
