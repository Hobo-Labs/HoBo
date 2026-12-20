import { z } from "zod";
import type { ParsedCommandReply } from "./_generated/cue/claude_app/parse.js";

export type DataNode =
	| Readonly<{ kind: "text"; text: string; tone?: "yes" | "no" | "none" }>
	| Readonly<{ kind: "list"; items: readonly KeyedNode[] }>
	| Readonly<{ kind: "fields"; entries: readonly DataField[] }>
	| Readonly<{ kind: "table"; table: DataTable }>;

export type KeyedNode = Readonly<{ key: string; node: DataNode }>;

export type DataField = Readonly<{
	key: string;
	label: string;
	node: DataNode;
}>;

export type DataTable = Readonly<{
	columns: readonly Readonly<{ key: string; label: string }>[];
	rows: readonly Readonly<{
		key: string;
		cells: readonly DataNode[];
		rest: readonly DataField[];
	}>[];
	hidden: number;
}>;

export const MAX_ROWS = 50;
const MAX_COLUMNS = 6;
const HIDDEN_KEYS: ReadonlySet<string> = new Set(["command", "subcommand"]);

const OPTION_KEYS = ["subcommands", "available"] as const;

const OptionsSchema = z.array(z.string()).min(1);

const WORD_SPELLINGS: ReadonlyMap<string, string> = new Map([
	["adr", "ADR"],
	["api", "API"],
	["cd", "CD"],
	["ci", "CI"],
	["dir", "directory"],
	["dns", "DNS"],
	["http", "HTTP"],
	["iac", "IaC"],
	["id", "ID"],
	["ids", "IDs"],
	["json", "JSON"],
	["oci", "OCI"],
	["pid", "PID"],
	["slo", "SLO"],
	["ttl", "TTL"],
	["uri", "URI"],
	["url", "URL"],
	["urls", "URLs"],
]);

export function labelOf(key: string): string {
	const words = key
		.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
		.replace(/[_-]+/gu, " ")
		.trim()
		.toLowerCase()
		.split(/\s+/u)
		.map((word) => WORD_SPELLINGS.get(word) ?? word)
		.join(" ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

function isCollection(node: DataNode): boolean {
	switch (node.kind) {
		case "fields":
			return node.entries.length > 0;
		case "list":
			return node.items.length > 0;
		case "table":
			return node.table.rows.length > 0;
		case "text":
			return false;
	}
}

function withoutRepeatsOf(
	shown: ReadonlySet<string>,
	node: DataNode,
): DataNode {
	switch (node.kind) {
		case "fields":
			return {
				kind: "fields",
				entries: node.entries
					.filter((field) => !shown.has(JSON.stringify(field.node)))
					.map((field) => ({
						...field,
						node: withoutRepeatsOf(shown, field.node),
					})),
			};
		case "list":
			return {
				kind: "list",
				items: node.items.map((item) => ({
					...item,
					node: withoutRepeatsOf(shown, item.node),
				})),
			};
		default:
			return node;
	}
}

export function isLeaf(node: DataNode): boolean {
	switch (node.kind) {
		case "text":
			return true;
		case "list":
			return node.items.length === 0;
		case "fields":
			return node.entries.length === 0;
		default:
			return false;
	}
}

function fieldsOf(entries: readonly (readonly [string, DataNode])[]): DataNode {
	const values = entries.filter(([, node]) => isLeaf(node));
	const records = entries.filter(([, node]) => !isLeaf(node));
	return {
		kind: "fields",
		entries: [...values, ...records].map(([key, node]) => ({
			key,
			label: labelOf(key),
			node,
		})),
	};
}

function tableOf(
	rows: readonly Readonly<{ entries: readonly DataField[] }>[],
): DataTable {
	const counts = new Map<string, number>();
	for (const row of rows)
		for (const field of row.entries)
			if (field.node.kind === "text")
				counts.set(field.key, (counts.get(field.key) ?? 0) + 1);
	const columns = [...counts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, MAX_COLUMNS)
		.map(([key]) => key);
	const shown = new Set(columns);
	return {
		columns: columns.map((key) => ({ key, label: labelOf(key) })),
		rows: rows.slice(0, MAX_ROWS).map((row, index) => ({
			key: `row-${index}`,
			cells: columns.map(
				(key) =>
					row.entries.find((field) => field.key === key)?.node ?? {
						kind: "text",
						text: "",
						tone: "none",
					},
			),
			rest: row.entries.filter((field) => !shown.has(field.key)),
		})),
		hidden: Math.max(0, rows.length - MAX_ROWS),
	};
}

function listOf(items: readonly DataNode[]): DataNode {
	const rows = items.flatMap((item) => (item.kind === "fields" ? [item] : []));
	if (items.length > 0 && rows.length === items.length)
		return { kind: "table", table: tableOf(rows) };
	return {
		kind: "list",
		items: items.map((node, index) => ({ key: `item-${index}`, node })),
	};
}

export const DataNodeSchema: z.ZodType<DataNode> = z.lazy(() =>
	z.union([
		z.string().transform((text): DataNode => ({ kind: "text", text })),
		z.number().transform(
			(value): DataNode => ({
				kind: "text",
				text: value.toLocaleString(),
			}),
		),
		z.boolean().transform(
			(value): DataNode => ({
				kind: "text",
				text: value ? "Yes" : "No",
				tone: value ? "yes" : "no",
			}),
		),
		z
			.null()
			.transform(
				(): DataNode => ({ kind: "text", text: "None", tone: "none" }),
			),
		z.array(DataNodeSchema).transform(listOf),
		z
			.record(z.string(), DataNodeSchema)
			.transform((record) => fieldsOf(Object.entries(record))),
	]),
);

export function replyData(
	data: ParsedCommandReply["data"],
	shownAsOptions?: string,
): DataNode | undefined {
	if (data === undefined) return undefined;
	const visible = Object.fromEntries(
		Object.entries(data).filter(
			([key]) => !HIDDEN_KEYS.has(key) && key !== shownAsOptions,
		),
	);
	const parsed = DataNodeSchema.safeParse(visible);
	if (!parsed.success) return undefined;
	const node = parsed.data;
	if (node.kind !== "fields") return node;
	if (node.entries.length === 0) return undefined;
	const shown = new Set(
		node.entries
			.filter((field) => isCollection(field.node))
			.map((field) => JSON.stringify(field.node)),
	);
	return {
		kind: "fields",
		entries: node.entries.map((field) => ({
			...field,
			node: withoutRepeatsOf(shown, field.node),
		})),
	};
}

export type ReplyOptions = Readonly<{
	kind: (typeof OPTION_KEYS)[number];
	values: readonly string[];
}>;

export function optionsOf(reply: ParsedCommandReply): ReplyOptions | null {
	for (const kind of OPTION_KEYS) {
		if (kind === "available" && reply.ok) continue;
		const parsed = OptionsSchema.safeParse(reply.data?.[kind]);
		if (parsed.success) return { kind, values: parsed.data };
	}
	return null;
}

export type Step = Readonly<{ text: string; commands: readonly string[] }>;

export function stepsOf(lines: readonly string[]): readonly Step[] {
	const steps: { text: string; commands: string[] }[] = [];
	for (const line of lines) {
		const last = steps.at(-1);
		if (last && /^\s/u.test(line)) last.commands.push(line.trim());
		else steps.push({ text: line, commands: [] });
	}
	return steps;
}
