import { collectUnique } from "@hobo/core/collect-unique";
import { Markup, markup } from "./markup.js";

export { Markup, markup };

export type StageLink = Readonly<{
	kind: string;
	name: string;
	stage?: boolean;
}>;

export type Stage = Readonly<{
	name: string;
	upstream: readonly StageLink[];
	rows: readonly (readonly [string, ...Markup[]])[];
	details?: Markup;
}>;

export type StageWords = Readonly<{
	table: string;
	columns: readonly [string, ...string[]];
	noUpstream: string;
	noRows: string;
}>;

export const stageCss = `.stages{list-style:none;padding:0;margin:0;border:2px solid var(--ink);border-radius:12px;background:var(--paper);box-shadow:4px 4px 0 var(--ink)}
.stage{padding:clamp(.8rem,2vw,1.3rem)}
.stage+.stage{border-top:2px solid color-mix(in srgb,var(--ink) 24%,transparent)}
.stage:target{outline:2px solid var(--spark);outline-offset:-3px}
.stage h3{margin:0 0 .35rem;overflow-wrap:anywhere}
.edges,.empty{color:var(--mute);margin:.25rem 0 .65rem}
.edges a{color:inherit}
.table-scroll{overflow:auto;margin-top:.85rem}
.stage table{width:100%;table-layout:fixed;border-collapse:collapse;text-align:left}
.stage thead th:first-child{width:40%}
.stage :is(th,td){padding:.45rem .8rem .45rem 0;border-bottom:1px solid color-mix(in srgb,var(--ink) 24%,transparent);vertical-align:top;overflow-wrap:anywhere}
.stage :is(th,td):last-child{padding-right:0}
.stage th{font-size:.9rem}`;

export function stageList(
	stages: readonly Stage[],
	words: StageWords,
): Markup | undefined {
	const known = collectUnique(
		stages.map(({ name }, index) => ({ name, index })),
		({ name }) => name,
		() => false,
	);
	if (known.kind !== "ok") return undefined;
	const link = ({ kind, name, stage }: StageLink, position: number) => {
		const target = stage ? known.entries.get(name) : undefined;
		const separator = position === 0 ? "" : " · ";
		return target === undefined
			? markup`${separator}${kind}: ${name}`
			: markup`${separator}${kind}: <a href="${`#stage-${target.index}`}">${name}</a>`;
	};
	const items = stages.map(({ name, upstream, rows, details }, index) => {
		const table =
			rows.length === 0
				? markup`<p class="empty">${words.noRows}</p>`
				: markup`<div class="table-scroll"><table aria-label="${`${name} ${words.table}`}"><thead><tr>${words.columns.map((column) => markup`<th scope="col">${column}</th>`)}</tr></thead><tbody>${rows.map(([head, ...cells]) => markup`<tr><th scope="row">${head}</th>${cells.map((cell) => markup`<td>${cell}</td>`)}</tr>`)}</tbody></table></div>`;
		return markup`<li class="stage" id="${`stage-${index}`}" tabindex="-1"><h3>${name}</h3><p class="edges">${upstream.length === 0 ? words.noUpstream : upstream.map(link)}</p>${table}${details}</li>`;
	});
	return markup`<ol class="stages">${items}</ol>`;
}
