import { createHash } from "node:crypto";
import type { FeedRequest, FeedResponse } from "@hobo/cd-core";
import type { CdHost } from "@hobo/cli/cd-platform";
import {
	Markup,
	markup,
	stageCss,
	stageList,
} from "@hobo/ui-control-api/stages";
import { z } from "zod";

import { CD_TOPOLOGY_PATH, escapeHtml } from "./dashboard-html.js";
import { deliveryCss, deliveryForm, deliveryScript } from "./delivery-ui.js";
import {
	deliveryHtml,
	nodeDelivery,
	type Origins,
	openProposal,
	proposalsHtml,
	rollbackButton,
} from "./delivery-view.js";
import { releaseDashboard } from "./release-dashboard.js";
import { releaseCss, releaseScript } from "./release-ui.js";

export { CD_TOPOLOGY_PATH } from "./dashboard-html.js";

const pipeline = z.object({
	ok: z.literal(true),
	value: z.object({
		pipeline: z.object({
			name: z.string(),
			bindle: z.string(),
			nodes: z
				.array(
					z.object({
						name: z.string(),
						originSlots: z
							.array(
								z.object({
									name: z.string(),
									fromSources: z.array(z.string()).default([]),
								}),
							)
							.default([]),
					}),
				)
				.default([]),
		}),
		nodes: z.array(
			z.object({
				name: z.string(),
				edges: z.object({
					fromNodes: z.array(z.string()),
					fromSources: z.array(z.string()),
				}),
				camps: z.array(
					z.object({
						campId: z.string(),
						buildId: z.string().optional(),
						setId: z.string().optional(),
					}),
				),
				delivery: nodeDelivery,
			}),
		),
		proposals: z.array(openProposal),
	}),
});

type Pipeline = z.infer<typeof pipeline>["value"];

export const dashboardCss = `
:root{color-scheme:light;--ink:#101010;--paper:#ffffff;--field:#f2f1ec;--mute:#4a4a46;--line:#c9c8c2;--spark:#c5301c}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--ink:#f2f1ec;--paper:#111111;--field:#0a0a0a;--mute:#c9c8c2;--line:#4a4a46;--spark:#ff7a63}}
*{box-sizing:border-box}body{margin:0;padding:clamp(1rem,4vw,3rem);background:var(--field);color:var(--ink);font:1rem/1.55 system-ui,sans-serif}
main{max-width:68rem;margin:auto}.masthead{border-bottom:3px solid var(--ink);padding-bottom:1.45rem}
h1,h2,h3{line-height:1.18;overflow-wrap:anywhere}h1{font:700 clamp(2rem,5vw,3.65rem)/1.1 Chewy,Georgia,serif;margin:.1rem 0 1rem}
h2{font-size:1.5rem;margin:1.8rem 0 .7rem}h3{font-size:1.15rem;margin:0 0 .35rem}
form{display:flex;align-items:end;flex-wrap:wrap;gap:.65rem}label{display:grid;gap:.3rem;flex:1 1 16rem;max-width:27rem;font-weight:700}
input,button{font:inherit;min-height:2.75rem;padding:.45rem .7rem;border:2px solid var(--ink);border-radius:5px;background:var(--paper);color:var(--ink)}
button{background:var(--ink);color:var(--paper);font-weight:700;cursor:pointer}button:hover{background:var(--paper);color:var(--ink)}
:focus-visible{outline:3px solid var(--spark);outline-offset:3px}
${stageCss}
code{font:inherit;font-family:ui-monospace,monospace;font-size:.93em;overflow-wrap:anywhere}.error{color:var(--spark);font-weight:700}
${releaseCss}
${deliveryCss}
`;
const hash = (value: string) =>
	createHash("sha256").update(value).digest("base64");
const styleHash = hash(dashboardCss);

function originsOf({ nodes, pipeline }: Pipeline, name: string): Origins {
	const slotsOf = (stage: string) =>
		pipeline.nodes.find((node) => node.name === stage)?.originSlots ?? [];
	const sources = new Set<string>();
	const reached = new Set([name]);
	for (const stage of reached) {
		const edges = nodes.find((node) => node.name === stage)?.edges;
		for (const source of [
			...(edges?.fromSources ?? []),
			...slotsOf(stage).flatMap(({ fromSources }) => fromSources),
		])
			sources.add(source);
		for (const upstream of edges?.fromNodes ?? []) reached.add(upstream);
	}
	return { sources: [...sources], slots: slotsOf(name) };
}

function pipelineHtml(data: Pipeline, operator: boolean): string | undefined {
	const stages = stageList(
		data.nodes.map((node) => {
			const origins = originsOf(data, node.name);
			return {
				name: node.name,
				upstream: [
					...node.edges.fromSources.map((name) => ({ kind: "Source", name })),
					...origins.slots.map(({ name, fromSources }) => ({
						kind: name,
						name: fromSources.join(", "),
					})),
					...node.edges.fromNodes.map((name) => ({
						kind: "Stage",
						name,
						stage: true,
					})),
				],
				rows: node.camps.map((camp) => [
					camp.campId,
					markup`<code>${camp.buildId ?? "None"}</code>`,
					markup`<code>${camp.setId ?? "None"}</code>${operator ? Markup.trusted(rollbackButton(camp, node.delivery)) : undefined}`,
				]),
				details: Markup.trusted(
					deliveryHtml(
						{
							pipeline: data.pipeline.name,
							node: node.name,
							origins,
							camps: node.camps,
						},
						node.delivery,
						operator,
					),
				),
			};
		}),
		{
			table: "deployments",
			columns: ["Camp", "Current builds", "Current Set"],
			noUpstream: "No upstream stages or sources",
			noRows: "No Camps assigned.",
		},
	);
	if (stages === undefined) return undefined;
	return `<h2>${escapeHtml(data.pipeline.name)}</h2>${operator ? deliveryForm : ""}${proposalsHtml(data.proposals, operator)}${
		data.nodes.length === 0
			? '<p class="empty">This pipeline has no stages.</p>'
			: stages
	}`;
}

function page(
	query: string,
	status: number,
	content: string,
	releases = false,
	review = false,
): FeedResponse {
	const live = releases && status === 200;
	const script = live
		? releaseScript
		: review && status === 200
			? deliveryScript
			: undefined;
	const title = releases ? "Application releases" : "Deployment topology";
	const masthead = releases
		? ""
		: `<form action="${CD_TOPOLOGY_PATH}" method="get"><label>Pipeline name<input name="pipeline" value="${escapeHtml(query)}" maxlength="256" required></label><button type="submit">View pipeline</button></form>`;
	const navigation = `<nav aria-label="HoBo CD"><a href="${CD_TOPOLOGY_PATH}"${releases ? "" : ' aria-current="page"'}>Topology</a><a href="${CD_TOPOLOGY_PATH}?view=releases"${releases ? ' aria-current="page"' : ""}>Releases</a>${script !== undefined && review ? '<a href="/v1/cd/dashboard/review">Review actions</a>' : ""}</nav>`;
	const policy =
		script === undefined
			? ""
			: `; script-src 'sha256-${hash(script)}'; connect-src 'self'`;

	const headers = {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"content-security-policy": `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'${policy}`,
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
	};
	if (status === 405) Object.assign(headers, { allow: "GET, HEAD" });
	return {
		status,
		headers,
		body: new TextEncoder().encode(
			`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · HoBo CD</title><style>${dashboardCss}</style></head><body><main><header class="masthead">${navigation}<h1>${title}</h1>${masthead}</header>${content}</main>${script === undefined ? "" : `<script>${script}</script>`}</body></html>`,
		),
	};
}

const governanceTerm =
	/^(?:camp|governance(?:-.*)?|drift|health|compliance|violations|budget|approvals)$/iu;

const asksForGovernance = (search: URLSearchParams) =>
	[...search.keys(), ...search.getAll("view")].some((term) =>
		governanceTerm.test(term),
	);

export async function cdTopologyPage(
	host: Pick<CdHost, "handle">,
	request: FeedRequest,
	signal: AbortSignal,
	review = false,
	operates: (app: string) => Promise<boolean> = async () => false,
): Promise<FeedResponse> {
	if (request.method !== "GET" && request.method !== "HEAD")
		return page(
			"",
			405,
			'<p class="error">Open this dashboard with a GET request.</p>',
		);
	const search = new URL(request.path, "http://cd.local").searchParams;
	if (asksForGovernance(search))
		return page(
			"",
			400,
			'<p class="error">This dashboard does not show Camp governance state. Run <code>hobo cd camp show &lt;camp&gt;</code> to read it, or <code>hobo cd compliance show &lt;camp&gt;</code> for compliance.</p>',
		);
	if (search.has("view") || search.has("release") || search.has("cursor")) {
		const result = await releaseDashboard(host, request, signal, search);
		return page("", result.status, result.content, true, review);
	}
	const name = search.get("pipeline");
	if (name === null)
		return page(
			"",
			200,
			'<p class="empty">Enter a pipeline name to view its stages and Camps.</p>',
		);
	const query = name.slice(0, 256);
	if (
		name.length > 256 ||
		!/^[\x21-\x7e]+$/u.test(name) ||
		name.includes("/") ||
		name === "." ||
		name === ".."
	)
		return page(
			query,
			400,
			'<p class="error">Enter a pipeline name without spaces or slashes.</p>',
		);
	const unavailable =
		'<p class="error">Pipeline data is unavailable. Try again in a moment.</p>';
	try {
		const result = await host.handle(
			{
				...request,
				method: "GET",
				path: `/v1/cd/pipelines/${encodeURIComponent(name)}`,
			},
			signal,
		);
		if (result.status === 404)
			return page(
				query,
				404,
				'<p class="error">Pipeline not found. Check its name and try again.</p>',
			);
		if (result.status !== 200 || !(result.body instanceof Uint8Array))
			return page(query, 503, unavailable);
		const data = pipeline.safeParse(
			JSON.parse(new TextDecoder().decode(result.body)),
		);
		const operator =
			review &&
			data.success &&
			(await operates(data.data.value.pipeline.bindle));
		const html = data.success
			? pipelineHtml(data.data.value, operator)
			: undefined;
		return html === undefined
			? page(query, 503, unavailable)
			: page(query, 200, html, false, operator);
	} catch {
		return page(query, 503, unavailable);
	}
}
