import { useId } from "react";
import type { ParsedCommandReply } from "./_generated/cue/claude_app/parse.js";
import { ownerHandoff } from "./owner-handoff.js";
import {
	type DataNode,
	isLeaf,
	MAX_ROWS,
	optionsOf,
	replyData,
	stepsOf,
} from "./reply-data.js";

type DataViewProps = Readonly<{ node: DataNode; depth?: number }>;

const OPEN_DEPTH = 2;
const LONG_TOKEN = /^\S{24,}$/u;
const LONG_TEXT = 280;
const PREVIEW = 72;

function countLabel(count: number, noun: string): string {
	return count === 1 ? `1 ${noun}` : `${count} ${noun}s`;
}

function DataNodeView({ node, depth = 0 }: DataViewProps) {
	if (depth >= OPEN_DEPTH && (node.kind === "fields" || node.kind === "list")) {
		const count =
			node.kind === "fields" ? node.entries.length : node.items.length;
		if (count > 0) {
			return (
				<details data-slot="data-nested">
					<summary>
						{countLabel(count, node.kind === "fields" ? "field" : "item")}
					</summary>
					<DataNodeView node={node} depth={0} />
				</details>
			);
		}
	}
	switch (node.kind) {
		case "text":
			if (node.text.length > LONG_TEXT)
				return (
					<details data-slot="data-long">
						<summary>{`${node.text.slice(0, PREVIEW).trimEnd()}…`}</summary>
						<pre>{node.text}</pre>
					</details>
				);
			return (
				<span
					data-slot="value"
					data-tone={node.tone}
					data-token={LONG_TOKEN.test(node.text) ? "long" : undefined}
				>
					{node.text}
				</span>
			);
		case "list":
			return isLeaf(node) ? (
				<span data-slot="value" data-tone="none">
					None
				</span>
			) : (
				<ul data-slot="data-list">
					{node.items.map((item) => (
						<li key={item.key}>
							<DataNodeView node={item.node} depth={depth + 1} />
						</li>
					))}
				</ul>
			);
		case "fields":
			return isLeaf(node) ? (
				<span data-slot="value" data-tone="none">
					None
				</span>
			) : (
				<dl data-slot="data-fields">
					{node.entries.map((field) => (
						<div
							key={field.key}
							data-group={isLeaf(field.node) ? undefined : ""}
						>
							<dt>{field.label}</dt>
							<dd>
								<DataNodeView node={field.node} depth={depth + 1} />
							</dd>
						</div>
					))}
				</dl>
			);
		case "table": {
			const { table } = node;
			const more = table.rows.some((row) => row.rest.length > 0);
			return (
				<div data-slot="data-table">
					<table>
						<thead>
							<tr>
								{table.columns.map((column) => (
									<th key={column.key} scope="col">
										{column.label}
									</th>
								))}
								{more ? <th scope="col">More</th> : null}
							</tr>
						</thead>
						<tbody>
							{table.rows.map((row) => (
								<tr key={row.key}>
									{row.cells.map((cell, column) => (
										<td
											key={table.columns[column]?.key ?? `cell-${column}`}
											data-label={table.columns[column]?.label}
										>
											<DataNodeView node={cell} />
										</td>
									))}
									{more ? (
										<td data-label="More">
											{row.rest.length > 0 ? (
												<details>
													<summary>
														{countLabel(row.rest.length, "field")}
													</summary>
													<DataNodeView
														node={{ kind: "fields", entries: row.rest }}
													/>
												</details>
											) : null}
										</td>
									) : null}
								</tr>
							))}
						</tbody>
					</table>
					{table.hidden > 0 ? (
						<p data-slot="data-more">
							Showing the first {MAX_ROWS}. {table.hidden} more are in the JSON.
						</p>
					) : null}
				</div>
			);
		}
	}
}

function headlineOf(message: string): string {
	return message.trim().split("\n", 1)[0] ?? "";
}

export function ReplyView({
	reply,
	onUse,
}: Readonly<{
	reply: ParsedCommandReply;
	onUse?: (args: string) => void;
}>) {
	const handoff = ownerHandoff(reply);
	const steps = handoff?.steps ?? reply.remediation ?? [];
	const options = optionsOf(reply);
	const data = replyData(reply.data, options?.kind);
	const optionsLabel = useId();
	return (
		<article data-slot="reply" data-ok={reply.ok}>
			<header data-slot="reply-head">
				<span data-slot="reply-state">{reply.ok ? "Done" : "Failed"}</span>
				<code>{reply.code}</code>
			</header>
			{reply.message.includes("\n") && data ? (
				<>
					<p data-slot="reply-message">{headlineOf(reply.message)}</p>
					<details data-slot="reply-full-text">
						<summary>Full text</summary>
						<pre>{reply.message.trim()}</pre>
					</details>
				</>
			) : reply.message.includes("\n") ? (
				<pre data-slot="reply-text">{reply.message.trim()}</pre>
			) : reply.message ? (
				<p data-slot="reply-message">{reply.message}</p>
			) : null}
			{handoff ? (
				<section data-slot="reply-handoff">
					<h3>Continue in a chat</h3>
					<p>
						Ask Claude in a chat to {handoff.action}. HoBo asks you there
						privately, so nothing is typed or shown here.
						{handoff.rerun ? " Then run this command again." : null}
					</p>
				</section>
			) : null}
			{steps.length > 0 ? (
				<section data-slot="reply-steps">
					<h3>{reply.ok ? "Suggestions" : "How to fix it"}</h3>
					<ol>
						{stepsOf(steps).map((step) => (
							<li key={step.text}>
								{step.text}
								{step.commands.length > 0 ? (
									<pre>{step.commands.join("\n")}</pre>
								) : null}
							</li>
						))}
					</ol>
				</section>
			) : null}
			{options ? (
				<section data-slot="reply-subcommands">
					<h3 id={optionsLabel}>
						{options.kind === "subcommands" ? "Subcommands" : "Available"}
					</h3>
					<ul aria-labelledby={optionsLabel}>
						{options.values.map((name) => (
							<li key={name}>
								{onUse ? (
									<button type="button" onClick={() => onUse(name)}>
										<code>{name}</code>
									</button>
								) : (
									<code>{name}</code>
								)}
							</li>
						))}
					</ul>
				</section>
			) : null}
			{data ? (
				<section data-slot="reply-data">
					<h3>Details</h3>
					<DataNodeView node={data} />
				</section>
			) : null}
			<details data-slot="reply-json">
				<summary>JSON</summary>
				<pre>
					{JSON.stringify(
						handoff ? { ...reply, remediation: steps } : reply,
						null,
						2,
					)}
				</pre>
			</details>
		</article>
	);
}
