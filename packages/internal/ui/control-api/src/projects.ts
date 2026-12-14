import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
	type IncidentStream,
	type OperationalFact,
	type OperationsView,
	type Project,
	projectOperations,
} from "@hobo/management/operations";
import {
	parseProjectCursor,
	parseProjectName,
	parseProjectSnapshot,
	parseProjectWindow,
} from "./_generated/cue/control_api/parse.js";
import type { OpenApiDocument } from "./server.js";

type ProjectSession = Readonly<{
	scope: Project;
	facts: Iterable<OperationalFact>;
	allowed: (scope: Project) => boolean;
	stream: IncidentStream;
	now: number;
}>;
export type ProjectReader = (
	request: IncomingMessage,
	project: string,
) => Promise<ProjectSession | undefined>;

function html(value: string) {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}
const style = `
:root{color-scheme:light dark;--paper:#fcfcf8;--ink:#26281f;--note:#54584d;--edge:#c8cbbf;--brand:#305b45;--alert:#a21c12}
@media(prefers-color-scheme:dark){:root{--paper:#191c17;--ink:#f4f5ed;--note:#bbc3b4;--edge:#535b50;--brand:#a2deb9;--alert:#ffae96}}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--paper);font:1.025rem/1.54 system-ui,sans-serif}
main{max-width:72rem;margin:auto;padding:1.2rem clamp(1rem,4vw,3rem) 4rem;overflow-wrap:anywhere}
header,nav,footer{display:flex;flex-wrap:wrap;gap:1.2rem;align-items:baseline;justify-content:space-between}
header{border-bottom:2px solid var(--ink);padding-block:.4rem 1.1rem}
h1{font:600 clamp(2rem,5vw,3.6rem)/1.05 Georgia,serif;margin:2rem 0 .75rem}
h2{margin:2rem 0 .75rem;line-height:1.25}h3{margin:.15rem 0}
a{color:var(--brand);text-underline-offset:.2em;font-weight:600}
span,small,time{color:var(--note)}.warn,.warn a{color:var(--alert)}
a:focus-visible,summary:focus-visible{outline:3px solid var(--brand);outline-offset:4px}
ol,ul{list-style:none;margin:0;padding:0}li{padding:.9rem 0;border-top:1px solid var(--edge)}
li p{margin:.3rem 0}.flow li{display:flex;align-items:baseline;gap:.75rem;flex-wrap:wrap}
code{font-size:.92em}summary{cursor:pointer;font-weight:600}
footer{margin-top:1.25rem;padding-top:1.25rem;border-top:1px solid var(--edge)}
`;
const home = (project: string) => `/projects/${encodeURIComponent(project)}`;
function revisionLink(view: OperationsView, revision: string) {
	return `${home(view.project)}/revisions/${encodeURIComponent(revision)}`;
}
function stamp(time: number | null) {
	if (
		time === null ||
		!Number.isSafeInteger(time) ||
		time < 0 ||
		time > 8_640_000_000_000_000
	)
		return "No observation";
	const when = new Date(time).toISOString();
	return `<time datetime="${when}">${when}</time>`;
}
function serviceLinks(view: OperationsView) {
	const base = revisionLink(view, view.revision ?? "");
	const link = (id: string) =>
		`<a href="${base}/services/${encodeURIComponent(id)}">${html(id)}</a>`;
	const services = view.services
		.map(
			(
				s,
			) => `<li${s.affected ? ' class="warn"' : ""}><h3>${link(s.id)} · ${s.affected && s.health !== "failed" ? "dependency failed" : html(s.health)}</h3><p>${html(s.action)}</p>
 <p>Owner ${html(s.owner)} · ${stamp(s.observed)}</p>
 <small>Routes ${html(s.routes.join(", ") || "none")} · Storage ${html(s.storage.join(", ") || "none")}</small>
 ${s.notices.map((n) => `<p>${html(n.advisory)} · ${html(n.status)} · ${stamp(n.observed)}<br>${html(n.action)}</p>`).join("")}</li>`,
		)
		.join("");
	const dependencies = view.services
		.map(
			(s) =>
				`<li${s.affected ? ' class="warn"' : ""}>${link(s.id)} ${s.dependencies.length ? `<span>depends on</span> ${s.dependencies.map(link).join(", ")}` : "has no recorded dependencies"} <span>${s.affected && s.health !== "failed" ? "dependency failed" : html(s.health)} · ${html(s.action)}</span></li>`,
		)
		.join("");
	return `<h2>Service health</h2><ul>${services || "<li>No recorded services. Check the Yard connection.</li>"}</ul>
 <h2>Dependency graph</h2><ul class="flow">${dependencies}</ul>`;
}
type Signals = ReturnType<IncidentStream["read"]>;
function logPage(stream: Signals, location: string) {
	const next = `${location}?after=${stream.cursor}`;
	return `<h2>Request history</h2>
 <p>${stream.failures} failures in ${stream.total} requests in this window. Updates are paused until you resume.</p>
 <nav><a href="${next}">Resume after ${stream.cursor}</a><a href="${location}">Latest window</a><a href="/v1${location}?export=1">Export recent events</a></nav>
 ${stream.restarted ? '<p class="warn">The stream restarted. Fetch the latest window to recover.</p>' : ""}
 ${stream.gaps.map((g) => `<p class="warn">Missing samples ${g.from}–${g.to}</p>`).join("")}
 ${stream.alerts.map((a) => `<p>Alert delivery for ${html(a.service)} · ${html(a.status ?? "unknown")} · <a href="#runbook">Open recovery steps</a></p>`).join("")}
 <ol>${stream.events.map((e) => `<li><strong${e.status >= 500 ? ' class="warn"' : ""}>HTTP ${e.status}</strong> · ${e.durationMs} ms · ${stamp(e.at)}<br><code>${e.request}</code> · ${html(e.revision)} / ${html(e.service)}</li>`).join("")}</ol>
 <footer id="runbook"><strong>Recovery steps</strong><span>Verify the probe on the affected revision. Check its dependencies. If the error began at release, request approval to restore the last healthy revision and recheck the same request.</span></footer>`;
}
function documentPage(
	view: OperationsView,
	logs: Signals | undefined,
	location: string,
	service: string | undefined,
) {
	const project = html(view.project);
	const title = html(service ?? view.project);
	const list = view.revisions
		.slice()
		.reverse()
		.map(
			(r) =>
				`<li><a href="${revisionLink(view, r.revision)}">${html(r.revision)}</a> · ${stamp(r.at)}</li>`,
		)
		.join("");
	return `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><meta charset="utf-8"><title>${title} · HoBo operations</title><style>${style}</style></head><body><main>
 <header><strong>HoBo / Operations</strong><a href="${home(view.project)}">${project} overview</a></header>
 <h1>${title}</h1><p>${html(view.environment)} · ${html(view.releaseState)} · ${view.revision ? `<a href="${revisionLink(view, view.revision)}">${html(view.revision)}</a>` : "No release"}</p>
 ${view.partial ? '<p role="alert" class="warn">Incomplete history. Check the Yard and refresh before taking action.</p>' : ""}
 ${logs ? logPage(logs, location) : `${serviceLinks(view)}<h2>Release history</h2><ol>${list}</ol><details><summary>Past exposure</summary><ul>${view.audit.map((n) => `<li>${html(n.node)} · ${html(n.advisory)} · ${html(n.revision)} · ${stamp(n.at)}</li>`).join("")}</ul></details>`}
 </main></body></html>`;
}

export async function handleProject(
	reader: ProjectReader,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
) {
	const css = createHash("sha256").update(style).digest("base64");
	res.setHeader("cache-control", "no-store");
	res.setHeader(
		"content-security-policy",
		`default-src 'none'; style-src 'sha256-${css}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	);
	res.setHeader("referrer-policy", "no-referrer");
	res.setHeader("x-content-type-options", "nosniff");
	const deny = () => res.writeHead(404).end();
	try {
		const match =
			/^\/(v1\/)?projects\/([^/]+)(?:\/revisions\/([^/]+)(?:\/services\/([^/]+))?)?\/?$/u.exec(
				url.pathname,
			);
		if (!match?.[2] || req.method !== "GET") return deny();
		const project = parseProjectName(decodeURIComponent(match[2]));
		const revision = match[3]
			? parseProjectName(decodeURIComponent(match[3]))
			: undefined;
		const service = match[4]
			? parseProjectName(decodeURIComponent(match[4]))
			: undefined;
		for (const key of url.searchParams.keys()) {
			if (url.searchParams.getAll(key).length !== 1) return deny();
			if (key === "after" && service) continue;
			if (
				key === "export" &&
				service &&
				match[1] &&
				url.searchParams.get(key) === "1"
			)
				continue;
			return deny();
		}
		const after = Number(
			parseProjectCursor(url.searchParams.get("after") ?? "0"),
		);
		if (!Number.isSafeInteger(after)) return deny();
		const session = await reader(req, project);
		if (
			!session ||
			session.scope.project !== project ||
			!session.allowed(session.scope)
		)
			return deny();
		const { scope, allowed, now } = session;
		const history: OperationalFact[] = [];
		for (const fact of session.facts) {
			if (history.length >= 100000) return deny();
			history.push(fact);
		}
		let view = projectOperations(scope, allowed, history, now);
		if (revision && revision !== view.revision) {
			const item = view.revisions.map((r) => r.revision).lastIndexOf(revision);
			if (item < 0) return deny();
			const following = view.revisions[item + 1];
			if (!following) return deny();
			view = projectOperations(scope, allowed, history, now, following.seq - 1);
		}
		if (
			service &&
			!view.services.some((s) => parseProjectName(s.id) === service)
		)
			return deny();

		const signals =
			service && revision
				? session.stream.read(
						(bound) =>
							bound.tenant === scope.tenant &&
							bound.environment === scope.environment &&
							bound.project === project &&
							allowed(bound),
						after,
						revision,
						service,
					)
				: undefined;
		const payload = signals
			? parseProjectWindow(signals)
			: parseProjectSnapshot(view);
		if (!allowed(scope)) return deny();
		if (match[1]) {
			if (url.searchParams.has("export"))
				res.setHeader(
					"content-disposition",
					'attachment; filename="events.json"',
				);
			res.setHeader("content-type", "application/json; charset=utf-8");
			return res.end(JSON.stringify(payload));
		}
		res.setHeader("content-type", "text/html; charset=utf-8");
		return res.end(documentPage(view, signals, url.pathname, service));
	} catch {
		return deny();
	}
}

export function projectsApi(): OpenApiDocument {
	const overview = "/v1/projects/{project}",
		revision = `${overview}/revisions/{revision}`;
	function read(summary: string, names: string[]) {
		return {
			get: {
				summary,
				parameters: names.map((name) => ({
					name,
					in: "path",
					required: true,
					schema: { type: "string" },
				})),
				responses: {
					"200": { description: summary },
					"404": { description: "Project or access unavailable" },
				},
			},
		};
	}
	const service = read("Bounded incident window", [
		"project",
		"revision",
		"service",
	]);
	return {
		paths: {
			[overview]: read("Project health", ["project"]),
			[revision]: read("Project revision", ["project", "revision"]),
			[`${revision}/services/{service}`]: {
				get: {
					...service.get,
					parameters: [
						...service.get.parameters,
						{
							name: "after",
							in: "query",
							schema: { type: "integer", minimum: 0 },
						},
						{
							name: "export",
							in: "query",
							schema: { type: "string", enum: ["1"] },
						},
					],
				},
			},
		},
	};
}
