import { createHash } from "node:crypto";
import { type Markup, markup } from "./markup.js";
import { palette } from "./palette.js";
import { stageCss } from "./stages.js";

const style = `
${palette}
*{box-sizing:border-box}
body{background:var(--paper);color:var(--ink);font:1rem/1.5 system-ui,sans-serif;margin:0}
header,main{max-width:72rem;margin:auto;padding:1rem clamp(1rem,4vw,2rem);overflow-wrap:anywhere}
main{padding-bottom:4rem}
header{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem 1.5rem;border-bottom:2px solid}
header b{font-size:1.5rem;letter-spacing:-.04em}
header>div{margin-left:auto}
nav ul,.row,header>div{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem}
nav ul,.list{list-style:none;margin:0;padding:0}
nav a{display:inline-block;padding:.5rem 0}
nav a[aria-current]{border-bottom:3px solid}
h1,h2,h3{line-height:1.15;letter-spacing:-.03em;margin:0}
h1{font-size:clamp(2rem,5vw,3.25rem);margin-block:1rem .5rem}
h2{font-size:1.45rem}
h3{font-size:1.12rem}
section{margin-top:1.6rem;border-top:2px solid;padding-top:1.3rem}
section>h2{margin-bottom:.8rem}
header form{display:flex;flex-wrap:wrap;align-items:end;gap:.75rem}
header>div{align-items:end}
header>div>.mute{align-content:center;min-height:2.75rem}
.list>li{border-top:1px solid color-mix(in srgb,var(--ink) 24%,transparent);padding:.9rem 0}
.facts{display:flex;flex-wrap:wrap;gap:.25rem 1.5rem;margin:.4rem 0 0}
.facts dt,.facts dd{display:inline;margin:0}
.facts dt{color:var(--mute);margin-right:.4rem}
.mute,small,time{color:var(--mute)}
.alert{border-left:3px solid var(--spark);padding:.2rem .75rem;font-weight:600}
a{color:inherit;font-weight:600;text-underline-offset:.22em}
a:hover{text-decoration-thickness:2px}
button,input,select,textarea{background:var(--paper);border:1.5px solid var(--ink);border-radius:.25rem;color:var(--ink);font:inherit;max-width:100%;min-height:2.75rem;padding:.48rem .7rem}
button{cursor:pointer;font-weight:600}
button:hover{text-decoration:underline}
button.primary,a.primary{background:var(--ink);color:var(--paper)}
a.primary{border-radius:.25rem;display:inline-block;padding:.6rem .9rem;text-decoration:none}
button.danger{border-color:var(--spark);color:var(--spark)}
label{font-weight:600}
form.row{align-items:end}
form.row label{flex:1 1 12rem;min-width:0}
form.row label:has([type=datetime-local]){flex-basis:16rem}
label>input,label>select,label>textarea{display:block;margin-top:.25rem;width:100%}
textarea,pre{font-family:ui-monospace,monospace;font-size:.875rem}
pre{background:var(--cream);margin:0;padding:1rem;white-space:pre-wrap}
summary{cursor:pointer;font-weight:600;padding-block:.5rem}
:focus-visible{outline:3px solid var(--spark);outline-offset:3px}
.skip{background:var(--paper);left:1rem;padding:.6rem .9rem;position:absolute;top:-10rem}
.skip:focus{top:.5rem}
.widgets{display:grid;gap:1rem;grid-template-columns:repeat(4,minmax(0,1fr));margin-top:1rem}
[data-slot=widget]{background:var(--cream);min-width:0;padding:1rem 1.2rem}
[data-slot=widget] p{margin:.3rem 0 0}
[data-slot=widget-value],[data-slot=widget-headline]{font-size:1.75rem;font-weight:600}
[data-slot=widget-freshness]{display:none}
${stageCss}
@media(max-width:44rem){header>div{margin-left:0}.widgets{grid-template-columns:minmax(0,1fr)}[data-slot=widget]{grid-column:auto!important}}
`;

const source = (css: string) =>
	`'sha256-${createHash("sha256").update(css).digest("base64")}'`;
const spans = [1, 2, 3, 4].map((span) => source(`grid-column:span ${span}`));

const POLICY = [
	"default-src 'none'",
	`style-src ${source(style)}`,
	`style-src-attr 'unsafe-hashes' ${spans.join(" ")}`,
	"form-action 'self'",
	"frame-ancestors 'none'",
	"base-uri 'none'",
].join("; ");

export const consoleHeaders = {
	"cache-control": "no-store",
	"content-security-policy": POLICY,
	"content-type": "text/html; charset=utf-8",
	"referrer-policy": "same-origin",
	"x-content-type-options": "nosniff",
} as const;

export type ConsoleNavigation = Readonly<{
	label: string;
	path: string;
	current: boolean;
}>;

export function consoleDocument(
	page: Readonly<{
		title: string;
		body: Markup;
		navigation?: readonly ConsoleNavigation[];
		account?: Markup;
	}>,
): string {
	const { title, body, navigation = [], account } = page;
	const links = navigation.map(({ label, path, current }) =>
		current
			? markup`<li><a href="${path}" aria-current="page">${label}</a></li>`
			: markup`<li><a href="${path}">${label}</a></li>`,
	);
	const menu =
		links.length > 0
			? markup`<nav aria-label="Console"><ul>${links}</ul></nav>`
			: undefined;
	const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${markup`${title}`} · HoBo</title><style>${style}</style></head>`;
	return `${head}${markup`<body><a class="skip" href="#content">Skip to content</a><header><b>HoBo</b>${menu}${account}</header><main id="content" tabindex="-1"><h1>${title}</h1>${body}</main></body></html>`}`;
}
