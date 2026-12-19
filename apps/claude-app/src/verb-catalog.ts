import { CANONICAL_VERBS, verbHelpText } from "@hobo/cli-shell/verbs";

export type VerbEffect = "read" | "change" | "destructive";

export type TerminalReason =
	| "runs-until-stopped"
	| "owner-release"
	| "owner-cd";

const TERMINAL_ONLY: ReadonlyMap<string, TerminalReason> = new Map([
	["serve", "runs-until-stopped"],
	["deploy", "owner-release"],
	["cd", "owner-cd"],
]);

export type VerbEntry = Readonly<{
	name: string;
	role: string;
	summary: string;
	effect: VerbEffect;
	terminalOnly: TerminalReason | null;
	usage: readonly string[];
	about: readonly string[];
	examples: readonly (readonly string[])[];
}>;

export type RoleGroup = Readonly<{
	role: string;
	label: string;
	verbs: readonly VerbEntry[];
}>;

const READ_ROLES: ReadonlySet<string> = new Set([
	"read-only",
	"diagnostics",
	"observability",
]);

const DESTRUCTIVE: ReadonlySet<string> = new Set(["down", "erase"]);

const ROLE_ORDER = [
	"lifecycle",
	"local loop",
	"read-only",
	"diagnostics",
	"observability",
	"delivery",
	"identity",
	"authoring",
	"test loop",
	"distribution",
	"migration",
	"generation",
	"governance",
	"control plane",
	"SRE",
	"extensibility",
] as const;

const ROLE_LABELS: ReadonlyMap<string, string> = new Map([
	["read-only", "Inspect"],
	["diagnostics", "Diagnose"],
	["SRE", "Incident response"],
	["control plane", "Control plane"],
	["local loop", "Local loop"],
	["test loop", "Test loop"],
]);

const STUB = /is not yet implemented/u;

export function effectOf(name: string, role: string): VerbEffect {
	if (READ_ROLES.has(role)) return "read";
	return DESTRUCTIVE.has(name) ? "destructive" : "change";
}

export function roleLabel(role: string): string {
	return ROLE_LABELS.get(role) ?? role.charAt(0).toUpperCase() + role.slice(1);
}

export function tokenize(line: string): readonly string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let started = false;
	for (const char of line) {
		if (quote) {
			if (char === quote) quote = null;
			else current += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			started = true;
		} else if (/\s/u.test(char)) {
			if (started) tokens.push(current);
			current = "";
			started = false;
		} else {
			current += char;
			started = true;
		}
	}
	if (started) tokens.push(current);
	return tokens;
}

export function quoteArgs(args: readonly string[]): string {
	return args
		.map((arg) =>
			arg === "" || /[\s"']/u.test(arg) ? `"${arg.replaceAll('"', "'")}"` : arg,
		)
		.join(" ");
}

function section(lines: readonly string[], heading: RegExp): string[] {
	const start = lines.findIndex((line) => heading.test(line));
	if (start < 0) return [];
	const body: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.trim() === "") break;
		body.push(line.trim());
	}
	return body;
}

function paragraphs(lines: readonly string[]): string[] {
	const roleAt = lines.findIndex((line) => line.startsWith("Role:"));
	const rest = roleAt < 0 ? [] : lines.slice(roleAt + 1);
	const blocks: string[] = [];
	let block = "";
	for (const line of rest) {
		if (/^(Examples?|Usage):/u.test(line)) break;
		if (line.startsWith("Status:")) continue;
		if (line.trim() === "") {
			if (block !== "") blocks.push(block);
			block = "";
		} else {
			const text = line.trim().replace(/\s{2,}/gu, " — ");
			if (block === "") block = text;
			else block += `${/^\s/u.test(line) ? "\n" : " "}${text}`;
		}
	}
	if (block !== "") blocks.push(block);
	return blocks.filter((text) => !STUB.test(text));
}

export function parseHelp(
	name: string,
	text: string,
): Pick<VerbEntry, "usage" | "about" | "examples"> {
	const lines = text.split("\n");
	const usage = section(lines, /^Usage:/u);
	const examples = section(lines, /^Examples?:/u).flatMap((line) => {
		const tokens = tokenize(line);
		return tokens[0] === "hobo" && tokens[1] === name && tokens.length > 2
			? [tokens.slice(2)]
			: [];
	});
	return { usage, about: paragraphs(lines), examples };
}

function withoutSummary(about: readonly string[], summary: string): string[] {
	const [first, ...rest] = about;
	if (first === undefined || !first.startsWith(summary)) return [...about];
	const tail = first
		.slice(summary.length)
		.replace(/^\s*\([^)]*\)/u, "")
		.replace(/^\s*[:.;,—-]\s*/u, "")
		.trim();
	if (tail === "") return rest;
	return [`${tail.charAt(0).toUpperCase()}${tail.slice(1)}`, ...rest];
}

export function verbEntry(
	verb: Readonly<{ name: string; role: string; summary: string }>,
	help: string,
): VerbEntry {
	const parsed = parseHelp(verb.name, help);
	return {
		name: verb.name,
		role: verb.role,
		summary: verb.summary,
		effect: effectOf(verb.name, verb.role),
		terminalOnly: TERMINAL_ONLY.get(verb.name) ?? null,
		usage: parsed.usage,
		about: withoutSummary(parsed.about, verb.summary),
		examples: parsed.examples,
	};
}

export const VERBS: readonly VerbEntry[] = CANONICAL_VERBS.map((verb) =>
	verbEntry(verb, verbHelpText(verb.name)),
);

export const VERB_TOOLS: readonly string[] = VERBS.map((verb) => verb.name);

export function groupByRole(verbs: readonly VerbEntry[]): readonly RoleGroup[] {
	const known: readonly string[] = ROLE_ORDER;
	const roles = [
		...ROLE_ORDER,
		...new Set(
			verbs.map((verb) => verb.role).filter((r) => !known.includes(r)),
		),
	];
	return roles.flatMap((role) => {
		const members = verbs.filter((verb) => verb.role === role);
		return members.length === 0
			? []
			: [{ role, label: roleLabel(role), verbs: members }];
	});
}

export function matches(verb: VerbEntry, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (needle === "") return true;
	return [verb.name, verb.summary, roleLabel(verb.role)].some((text) =>
		text.toLowerCase().includes(needle),
	);
}
