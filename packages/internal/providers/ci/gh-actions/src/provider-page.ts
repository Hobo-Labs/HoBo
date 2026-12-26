import { randomBytes } from "node:crypto";
import { RUNNER_PROVIDER_CATALOG } from "@hobo/ci-runner-catalog/runner-order";
import {
	extraPlatforms,
	labelChoices,
	providerAccess,
} from "./provider-access.js";
import { PROVIDER_SETTINGS_PATH } from "./provider-settings.js";
import { providerWorkflow } from "./provider-workflow.js";
import {
	providerSetupSteps,
	RUNNER_INTEGRATION_PROVIDERS,
	RUNNER_PROVIDER_PROFILES,
} from "./runner-integrations.js";

export const providerPageProfiles = RUNNER_INTEGRATION_PROVIDERS.map((key) => {
	const profile = RUNNER_PROVIDER_PROFILES[key];
	return {
		...profile,
		access: providerAccess[key],
		platforms: extraPlatforms(key),
		labelPattern: profile.labelPattern.source,
		steps: providerSetupSteps[key],
		labels: [
			...new Set([
				profile.exampleLabel,
				...labelChoices(key),
				...(RUNNER_PROVIDER_CATALOG.get(key)?.sizes ?? []).map((size) =>
					size.label.replace("runs-on={run}/runner=", "runs-on-"),
				),
			]),
		],
	};
});

export function providerPage() {
	const nonce = randomBytes(18).toString("base64");
	return new Response(
		`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Runner providers · HoBo CI</title>
<style nonce="${nonce}">${style}</style></head>
<body><header><nav><b><i>H</i> HoBo CI</b><span> / &nbsp; Runner providers</span><small id="account">Signed out</small><button hidden id="logout">Sign out</button></nav></header>
<main><div class="top"><div><h1>Runner providers</h1><p>Connect your GitHub runners and choose which hosts can take jobs.</p></div><button id="login" class="primary">Sign in to configure</button></div>
<section id="notice" role="status">Loading your relay settings…</section>
<details id="workflow" hidden><summary>Use hosted providers in GitHub Actions</summary>
<p>Save this as .github/workflows/hobo.yml or add the route job to your workflow. Replace the build step with your commands. For an existing job, add route to its needs and use the runs-on expression below. GitHub schedules the route job on Ubuntu. The chosen provider bills the build directly.</p>
<p>Set PLATFORM to linux-x64, linux-arm64, windows-x64 or macos-arm64. To pin a configured provider or size, set HOBO_PROVIDER or HOBO_LABEL alongside PLATFORM in the route step. Set HOBO_JOB to the job name to require its machine from .hobo/ci.json at the run revision. Jog requires fresh repository access evidence. If nothing matches, routing fails before the build.</p>
<label>Build platform<select id="buildPlatform"></select></label><button id="copy">Copy workflow</button><pre id="yaml"></pre></details>
<div class="toolbar"><input id="search" type="search" placeholder="Search providers" aria-label="Search providers"><div id="filters"><button aria-pressed="true">All</button><button>Configured</button><button>Available</button></div><small id="count"></small></div>
<div id="cards"></div></main>
<dialog id="panel" aria-labelledby="name"><form id="editor">
<button type="button" id="close" aria-label="Close">×</button><small>PROVIDER SETUP</small><h2 id="name"></h2>
<h3>1 &nbsp; Connect your account</h3><p id="guide"></p>
<a id="visit" target="_blank" rel="noopener noreferrer">Open provider</a> &nbsp; <a id="docs" target="_blank" rel="noopener noreferrer">Documentation</a>
<h3>2 &nbsp; Configure the runner</h3>
<label id="existing">Saved integration<select id="choose"></select></label>
<label>GitHub organization <small>Optional</small><input id="org" maxlength="39" placeholder="All organizations on this account"></label>
<small>Install the vendor integration first. These build credentials are saved as references. Direct routing only selects a GitHub runner and never passes credentials to it.</small>
<label>Authentication<select id="auth"></select></label>
<label id="extra"></label>
<label>Choose a Linux size<select id="size"></select></label>
<label>Linux runner labels <small>Separate with commas</small><input list="labels" id="runner" required><datalist id="labels"></datalist></label>
<p id="match"></p>
<div id="probe"><label>Check a connected repository<select id="repo"></select></label>
<button type="button" id="preview">Check repository eligibility</button>
<button type="button" id="check">Check GitHub runners</button>
<p role="status" id="observation"></p></div>
<h3>3 &nbsp; Routing</h3>
<p id="access"></p>
<div id="direct" hidden>
<fieldset><legend>Connected repositories</legend><div id="targets"></div></fieldset>
<label>Priority <small>Lowest first, then integration ID</small><input type="number" min="1" max="999" id="priority"></label>
<label id="allow"><input type="checkbox" id="public"> Allow public repositories</label>
<label id="lizardRule"><input type="checkbox" id="lizardPersonal"> I installed Lizard Personal Runners for my personal repositories</label>
<label id="boatRule">Boat public users <small>Comma-separated GitHub logins. Leave empty only if Boat allows everyone.</small><input id="boatUsers"></label>
<fieldset id="other"><legend>Runner platforms</legend><label><input id="primaryLabels" type="checkbox" checked> Allow the primary Linux labels above</label><small>Select any additional labels that your plan supports.</small><div id="extras"></div>
<div id="customTuist"><label>Custom Tuist profile label (optional)<input id="tuistLabel" placeholder="tuist-xcode-26-4"></label><label>Profile platform<select id="tuistPlatform"><option>macos-arm64</option><option>linux-x64</option></select></label></div></fieldset>
<p>Enabling authorizes direct billing on your provider account for matching workflows. HoBo bridge budgets do not apply. Set spending limits with your provider.</p>
</div>
<label><input type="checkbox" id="enabled"> I completed provider setup. Allow matching jobs.</label>
<p id="bridge">HoBo still checks the relay offer, budget and repository policy.</p>
<p id="error" role="alert"></p><footer><button type="button" id="disconnect">Disconnect</button><button id="save" class="primary">Save settings</button></footer>
</form></dialog>
<script nonce="${nonce}">const workflow=${JSON.stringify(providerWorkflow)},catalog=${JSON.stringify(providerPageProfiles).replaceAll("<", "\\u003c")},path=${JSON.stringify(PROVIDER_SETTINGS_PATH)};${client}</script></body></html>`,
		{
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
				"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
			},
		},
	);
}

const style = `
details,
fieldset {
	background: white;
	border: 1px solid #d8e1eb;
	border-radius: 12px;
	padding: 14px;
	margin: 14px 0;
}
summary {
	cursor: pointer;
	font-weight: 650;
}
pre {
	overflow: auto;
	padding: 16px;
	background: #13273e;
	color: #f3f8ff;
	border-radius: 8px;
}
#targets,
#extras {
	max-height: 180px;
	overflow: auto;
}

* {
	box-sizing: border-box;
}
body {
	margin: 0;
	background: #f6f8fb;
	color: #19273b;
	font:
		15px / 1.5 system-ui,
		sans-serif;
}
header {
	background: #142337;
	color: white;
}
nav,
main {
	width: min(1170px, 92%);
	margin: auto;
}
nav,
.top,
.toolbar,
footer,
.card div {
	display: flex;
	align-items: center;
	gap: 14px;
}
nav {
	height: 68px;
}
nav b {
	font-size: 19px;
}
nav span,
nav small {
	color: #b9c8db;
}
i {
	display: inline-grid;
	place-items: center;
	background: #78efcc;
	color: #10283a;
	border-radius: 9px;
	width: 31px;
	height: 31px;
	margin-right: 6px;
	font-weight: 900;
}
#account,
#count,
#save {
	margin-left: auto;
}
.top {
	margin: 44px 0 24px;
	justify-content: space-between;
}
h1,
h2 {
	margin: 0;
	letter-spacing: -0.04em;
	font-size: clamp(28px, 4vw, 38px);
}
h2 {
	font-size: 28px;
}
p,
small {
	color: #58677d;
}
p {
	margin: 6px 0 14px;
}
h3 {
	font-size: 16px;
	border-top: 1px solid #e3e9f0;
	margin: 22px 0 10px;
	padding-top: 18px;
}
button,
input,
select {
	border-radius: 8px;
	padding: 10px 14px;
	border: 1px solid #d7dfe8;
	background: white;
	color: inherit;
	font: inherit;
}
button {
	cursor: pointer;
	font-weight: 600;
	font-size: 14px;
}
button:hover,
button:focus-visible {
	border-color: #00866a;
}
button:disabled {
	opacity: 0.6;
	cursor: default;
}
.primary {
	background: #006e59;
	color: white;
	border-color: #006e59;
}
a {
	color: #006e59;
	font-weight: 600;
}
section {
	background: #e8f0fc;
	padding: 15px 20px;
	border-radius: 10px;
	overflow-wrap: anywhere;
}
.toolbar {
	margin: 24px 0 18px;
}
.toolbar input {
	width: min(320px, 100%);
}
#filters {
	display: flex;
	gap: 4px;
}
#filters button {
	background: transparent;
	border: 0;
	color: #51637b;
}
#filters [aria-pressed="true"] {
	background: #dae4f1;
	color: #152c49;
}
#cards {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(min(100%, 310px), 1fr));
	gap: 16px;
}
.card {
	text-align: left;
	padding: 21px;
	background: white;
	border-radius: 14px;
	border: 1px solid #dde4ed;
	box-shadow: 0 2px 3px #17253805;
}
.card:hover {
	box-shadow: 0 5px 15px #14385d10;
}
.card strong {
	font-size: 17px;
}
.card i {
	width: 40px;
	height: 40px;
	font-style: normal;
	margin: 0;
}
.card:nth-child(3n) i {
	background: #dfd8ff;
}
.card:nth-child(3n + 2) i {
	background: #cce6ff;
}
.card small {
	margin-left: auto;
}
.card code {
	display: block;
	margin: 18px 0;
	font-size: 13px;
	color: #536780;
	overflow-wrap: anywhere;
}
.card span {
	color: #006e59;
}
.card em {
	font-style: normal;
	margin-left: auto;
	font-size: 12px;
	background: #f0f4f9;
	border-radius: 6px;
	padding: 4px 8px;
}
.active em {
	background: #d7f8ed;
	color: #00634c;
}
main {
	padding-bottom: 60px;
}
dialog {
	border: 0;
	border-radius: 18px;
	width: min(520px, 94%);
	padding: 28px;
	color: inherit;
}
dialog::backdrop {
	background: #09192c85;
}
label {
	display: block;
	margin: 12px 0;
	font-weight: 550;
}
label input:not([type="checkbox"]),
select {
	width: 100%;
	display: block;
	margin-top: 6px;
	font-weight: 400;
}
#close {
	float: right;
	font-size: 21px;
	padding: 1px 10px;
}
#error,
#disconnect {
	color: #aa3429;
}
#logout {
	background: #243650;
	border-color: #617088;
}
[hidden] {
	display: none !important;
}
@media (max-width: 670px) {
	nav span,
	#count {
		display: none;
	}
	.top,
	.toolbar {
		align-items: stretch;
		flex-direction: column;
	}
	.top {
		margin: 24px 0;
	}
	.toolbar input {
		width: 100%;
	}
	#filters button {
		padding: 8px;
	}
	dialog {
		padding: 18px;
	}
}
`;

const client = `
const el = (id) => document.getElementById(id);
const headers = {
	"x-hobo-owner-control": "1",
	"content-type": "application/json",
};
const call = (url, body) =>
	fetch(url, {
		headers,
		method: "POST",
		body: JSON.stringify(body),
		redirect: "error",
	});
let data,
	etag,
	filter = "All",
	selected,
	entry;
function node(tag, text) {
	const n = document.createElement(tag);
	n.textContent = text;
	return n;
}
function notice(text) {
	el("notice").hidden = !text;
	el("notice").textContent = text;
}
function entries(p) {
	return data?.integrations.filter((e) => e.provider === p.provider) || [];
}
function matched(p, labels) {
	return data?.offers.some(
		(o) => o.provider === p.provider && o.enabled && labels.includes(o.runsOn),
	);
}
function accessText(p) {
	return (
		(p.access[1] === "private"
			? "Private only"
			: p.access[1] === "opt-in"
				? "Public with vendor opt-in · Private"
				: "Public · Private") +
		(p.provider === "lizard"
			? " · Personal app required for users"
			: p.access[0] === "organization"
				? " · Organizations only"
				: "")
	);
}
function render() {
	const root = el("cards");
	root.replaceChildren();
	for (const p of catalog) {
		const list = entries(p),
			on = list.filter((e) => e.enabled);
		if (
			(filter === "Configured" && !list.length) ||
			(filter === "Available" && list.length)
		)
			continue;
		if (
			!(p.displayName + " " + p.provider + " " + p.labels.join(" "))
				.toLowerCase()
				.includes(el("search").value.toLowerCase())
		)
			continue;
		const card = node("button", ""),
			row = node("div", ""),
			bottom = node("div", "");
		card.className = "card" + (on.length ? " active" : "");
		row.append(
			node("i", p.displayName.slice(0, 2).toUpperCase()),
			node("strong", p.displayName),
			node(
				"small",
				p.provider === "flamewill"
					? "ARM64"
					: Object.keys(p.platforms).length
						? "Multi"
						: "x64",
			),
		);
		const status = on.some((e) => data.routing?.some((r) => r.id === e.id))
			? "Direct routing"
			: data?.directRouting && on.length
				? "Choose repositories"
				: on.some((e) => matched(p, e.runsOn))
					? "Offer matched"
					: on.length
						? "Awaiting offer"
						: list.length
							? "Paused"
							: data?.disconnected.includes(p.provider)
								? "Disconnected"
								: "Not configured";
		bottom.append(
			node("span", list.length ? "Manage →" : "Set up →"),
			node("em", status),
		);
		card.append(
			row,
			node("small", accessText(p)),
			node("code", list[0]?.runsOn.join(", ") || p.exampleLabel),
			bottom,
		);
		card.onclick = () => openPanel(p);
		root.append(card);
	}
	el("count").textContent = root.childElementCount + " providers";
	if (!root.childElementCount)
		root.append(node("p", "No matching providers. Try a different filter."));
}
async function load() {
	const r = await fetch(path, {
		headers,
		redirect: "error",
		cache: "no-store",
	});
	if (!r.ok && r.status !== 401)
		throw Error(
			r.status === 403
				? "Your session needs policy read access."
				: "Provider storage is unavailable. Check the relay binding and retry.",
		);
	data = r.ok ? await r.json() : null;
	etag = r.headers.get("etag");
	el("workflow").hidden = !data?.directRouting;
	const platforms = new Set();
 for (const rule of [...(data?.routing || [])].sort((a,b)=>a.priority-b.priority || a.id.localeCompare(b.id))) {
  const saved = data.integrations.find(e=>e.id === rule.id && e.enabled);
  if (!saved) continue;
  if (rule.primaryLabels) platforms.add(saved.provider === "flamewill" ? "linux-arm64" : "linux-x64");
  const profile = catalog.find(p=>p.provider === saved.provider);
  for (const [name,labels] of Object.entries(profile.platforms))
   if (rule.additionalLabels.some(label=>labels.includes(label))) platforms.add(name);
  if (rule.tuistProfile) platforms.add(rule.tuistProfile.platform);
 }
 if (!platforms.size) platforms.add("linux-x64");
 const picker = el("buildPlatform");
 picker.replaceChildren(...Array.from(platforms, name=>new Option(name,name)));
 picker.onchange = () => {
  el("yaml").textContent = workflow.replace("RELAY_ORIGIN", location.origin).replace("PLATFORM: linux-x64", "PLATFORM: " + picker.value);
  el("copy").textContent = "Copy workflow";
 };
 picker.onchange();
	el("copy").onclick = async () => {
		try {
			await navigator.clipboard.writeText(el("yaml").textContent);
			el("copy").textContent = "Copied";
		} catch {
			notice("Select and copy the workflow text below.");
		}
	};
	el("account").textContent = data?.accountId || "Signed out";
	el("login").hidden = !!data;
	el("logout").hidden = !data;
	notice(
		!data
			? "Sign in to load and save your account settings across sessions."
			: !data.canWrite
				? "This account has read-only access."
				: "",
	);
	render();
	return !!data;
}
async function signIn() {
	const result = await call("/ci/providers/login", {});
	if (!result.ok) throw Error("Could not start sign-in.");
	const flow = await result.json();
	const local = !!flow.code;
	if (local) {
		notice(
			"Approve this browser from your signed-in terminal within two minutes. ",
		);
		el("notice").append(
			node(
				"code",
				"HOBO_CI_RELAY_URL=" +
					location.origin +
					" hobo ci providers --pair " +
					flow.code,
			),
		);
	} else {
		notice("Enter " + flow.user_code + " on GitHub, then return here. ");
		const link = node("a", "Open GitHub");
		link.href = "https://github.com/login/device";
		link.target = "_blank";
		link.rel = "noopener noreferrer";
		el("notice").append(link);
	}
	const until = Date.now() + 1000 * (flow.expires_in || 120);
	let delay = local ? 2 : Math.max(5, flow.interval || 5);
	while (Date.now() < until) {
		await new Promise((done) => setTimeout(done, delay * 1000));
		if (local) {
			const poll = await fetch(path, {
				headers,
				redirect: "error",
				cache: "no-store",
			});
			if (poll.status === 401) continue;
			await load();
			return;
		}
		const r = await call("/ci/providers/token", {
			device_code: flow.device_code,
		});
		if (r.ok) {
			await load();
			return;
		}
		const problem = await r.json();
		if (problem.error === "slow_down") delay += 5;
		else if (problem.error !== "authorization_pending")
			throw Error(
				"GitHub sign-in declined or expired. Check organization access.",
			);
	}
	throw Error("Sign-in timed out. Start again.");
}
function extra() {
	const method = el("auth").value,
		box = el("extra");
	box.replaceChildren();
	if (!["oidc", "secret-ref"].includes(method)) return;
	box.textContent =
		method === "oidc" ? "Depot project ID" : "Owner store reference";
	const field = node("input", "");
	field.required = true;
	field.id = "detail";
	field.pattern =
		method === "oidc" ? "[a-z0-9]{6,32}" : "owner://[A-Z][A-Z0-9_]{0,63}";
	field.title =
		method === "oidc"
			? "Use 6 to 32 lowercase letters or digits."
			: "Use owner:// followed by an uppercase store name. Never enter a token.";
	field.value =
		method === "oidc"
			? entry?.auth.projectId || ""
			: entry?.auth.secretRef || "owner://" + selected.fallbackSecret;
	box.append(field, node("small", field.title));
}
function labels() {
	return el("runner")
		.value.split(",")
		.map((s) => s.trim());
}
function match() {
	el("observation").textContent = "";
	el("match").textContent = data?.directRouting
		? "Put your preferred Linux label first. A workflow may also request a saved label."
		: matched(selected, labels())
			? "These labels match a provisioned relay offer."
			: "No enabled bridge offer matches yet. You can save setup before provisioning.";
}
function checks(root, options, values) {
	el(root).replaceChildren(
		...options.map(([id, text]) => {
			const label = node("label", ""),
				input = document.createElement("input");
			input.type = "checkbox";
			input.value = id;
			input.checked = values.includes(id);
			label.append(input, " " + text);
			return label;
		}),
	);
}
function checked(root) {
	return Array.from(
		el(root).querySelectorAll("input:checked"),
		(input) => input.value,
	);
}
function populate() {
	const p = selected;
	entry = entries(p).find((e) => e.id === el("choose").value);
	el("org").value = entry?.organization || "";
	el("auth").value = entry?.auth.method || p.authMethods[0];
	extra();
	el("runner").value = entry?.runsOn.join(", ") || p.exampleLabel;
	el("size").replaceChildren(
		new Option("Use custom labels", ""),
		...p.labels.map((value) => new Option(value, value)),
	);
	el("size").value = p.labels.includes(el("runner").value)
		? el("runner").value
		: "";
	const policy = data?.routing?.find((r) => r.id === entry?.id);
	el("enabled").checked =
		!!entry?.enabled && (!data?.directRouting || !!policy);
	el("direct").hidden = !data?.directRouting;
	el("bridge").hidden = !!data?.directRouting;
	el("access").textContent =
		accessText(p) +
		(p.provider === "boat"
			? " · Turn on public access in Boat with boat ci public <account> on and mirror any user restrictions here."
			: p.provider === "depot"
				? " · Enable public repositories in Depot first."
				: "");
	el("priority").value = policy?.priority ?? 100;
	el("public").checked = !!policy?.publicRepositories;
	el("allow").hidden = p.access[1] === "private";
	el("lizardRule").hidden = p.provider !== "lizard";
	el("lizardPersonal").checked = !!policy?.lizardPersonal;
	el("primaryLabels").checked = policy?.primaryLabels ?? true;
	el("boatRule").hidden = p.provider !== "boat";
	el("boatUsers").value = policy?.boatUsers.join(", ") || "";
	checks(
		"targets",
		(data?.repositories || []).map((repo) => [
			repo.repositoryId,
			repo.repository,
		]),
		policy?.repositoryIds || [],
	);
	if (!data?.repositories.length)
		el("targets").textContent = "Connect the repository to HoBo CI first.";
	const extras = Object.entries(p.platforms).flatMap(([platform, labels]) =>
		labels.map((label) => [label, platform + " · " + label]),
	);
	el("other").hidden = !extras.length;
 el("customTuist").hidden = p.provider !== "tuist";
 el("tuistLabel").value = policy?.tuistProfile?.label || "";
 el("tuistPlatform").value = policy?.tuistProfile?.platform || "macos-arm64";
	checks("extras", extras, policy?.additionalLabels || []);
	el("error").textContent = !data ? "Sign in before saving." : "";
	match();
}
function openPanel(p) {
	el("preview").hidden = !data?.directRouting;
	el("probe").hidden = !data?.repositories.length;
	el("repo").replaceChildren(
		...(data?.repositories || []).map(
			(repo) => new Option(repo.repository, String(repo.repositoryId)),
		),
	);
	selected = p;
	el("name").textContent = p.displayName;
	el("guide").textContent = p.steps;
	el("visit").href = p.ceremonyUrl;
	el("docs").href = p.docsUrl;
	el("auth").replaceChildren(...p.authMethods.map((a) => new Option(a, a)));
	el("labels").replaceChildren(...p.labels.map((a) => new Option(a, a)));
	const saved = entries(p);
	el("existing").hidden = saved.length < 2;
	el("choose").replaceChildren(...saved.map((e) => new Option(e.id, e.id)));
	el("disconnect").hidden = !data?.canWrite || !saved.length;
	el("save").disabled = !data?.canWrite;
	populate();
	el("panel").showModal();
}
async function update(body) {
	el("save").disabled = el("disconnect").disabled = true;
	try {
		const r = await fetch(path, {
			method: "PUT",
			headers: { ...headers, "if-match": etag },
			body: JSON.stringify(body),
			redirect: "error",
		});
		if (!r.ok) {
			if (r.status === 409 || r.status === 401) {
				el("panel").close();
				await load();
				notice(
					"Settings or session changed. Review the current account and retry.",
				);
				return;
			}
			throw Error(
				r.status === 400
					? "Check organization, labels and authentication fields. Only references are accepted."
					: "Could not save settings. Check your session and write access.",
			);
		}
		el("panel").close();
		await load();
		notice(
			selected.displayName +
				(body.disconnect
					? " disconnected."
					: " settings saved to this account."),
		);
	} catch (err) {
		if (el("panel").open) el("error").textContent = err.message;
		else notice(err.message);
	} finally {
		el("save").disabled = !data?.canWrite;
		el("disconnect").disabled = false;
	}
}
el("repo").onchange = match;
el("preview").onclick = async () => {
	const p = selected,
		repo = el("repo").selectedOptions[0].textContent;
	const display = el("observation");
	el("preview").disabled = true;
	display.textContent = "Checking repository…";
	try {
		const query = new URLSearchParams({
			preview: repo,
			provider: p.provider,
			platform: p.provider === "flamewill" ? "linux-arm64" : "linux-x64",
		});
		const r = await fetch(path + "?" + query, {
			headers,
			redirect: "error",
			cache: "no-store",
		});
		if (!r.ok) throw Error("Could not verify GitHub repository access.");
		const status = await r.json();
		if (selected !== p || repo !== el("repo").selectedOptions[0]?.textContent)
			return;
		const state = status.private ? "Private" : "Public";
		const refusal = status.passedOver?.find((item) => item.key === p.provider && item.reason === "provider_access");
		const reason =
			status.ownerType !== "Organization" &&
			p.access[0] === "organization" &&
			!el("lizardPersonal").checked
				? "Requires an organization or supported personal app."
				: !status.private && p.access[1] === "private"
					? "Requires a private repository."
					: !status.private && !el("public").checked
						? "Public routing is off."
						: status.decision
							? "Saved Linux route uses " + status.decision.runner + "."
							: refusal?.detail || "No matching saved Linux route. Check the selected repositories, owner and access settings.";
		display.textContent = state + " · " + status.ownerType + " · " + reason;
	} catch (err) {
		display.textContent = err.message;
	} finally {
		el("preview").disabled = false;
	}
};
el("check").onclick = async () => {
	const repo = el("repo").value,
		p = selected;
	el("check").disabled = true;
	el("observation").textContent = "Checking GitHub…";
	try {
		const r = await fetch(
			path +
				"?" +
				new URLSearchParams({ repositoryId: repo, provider: p.provider }),
			{ headers, redirect: "error", cache: "no-store" },
		);
		if (!r.ok)
			throw Error("Check the HoBo GitHub App's access to Actions runners.");
		const result = await r.json();
		if (p !== selected || repo !== el("repo").value) return;
		const found = result.online.filter((label) => labels().includes(label));
		el("observation").textContent = found.length
			? "GitHub reports online runners for " + found.join(", ") + "."
			: "No matching online label in " +
				result.sampled +
				" runners checked. On-demand runners may only appear during a job.";
	} catch (err) {
		el("observation").textContent = err.message;
	} finally {
		el("check").disabled = false;
	}
};
el("editor").onsubmit = (event) => {
	event.preventDefault();
	const auth = { method: el("auth").value };
	if (auth.method === "oidc") auth.projectId = el("detail").value.trim();
	if (auth.method === "secret-ref") auth.secretRef = el("detail").value.trim();
	const runsOn = labels();
	if (runsOn.some((label) => !new RegExp(selected.labelPattern).test(label))) {
		el("error").textContent =
			"Choose a supported label such as " + selected.exampleLabel;
		return;
	}
	const repositoryIds = checked("targets").map(Number);
	const policy = data?.routing?.find((rule) => rule.id === entry?.id);
	const repositoryAccess = policy?.repositoryAccess?.filter((row) =>
		data.repositories.some((repo) => repositoryIds.includes(repo.repositoryId) && repo.repository.toLowerCase() === row.repository.toLowerCase())
	);
	const tuistLabel = el("tuistLabel").value.trim();
 if (!el("primaryLabels").checked && !checked("extras").length && !tuistLabel) {
		el("error").textContent = "Choose at least one runner label.";
		return;
	}
	if (data?.directRouting && el("enabled").checked && !repositoryIds.length) {
		el("error").textContent =
			"Choose a connected repository to enable direct routing.";
		return;
	}
	update({
		...(data?.directRouting
			? {
					routing: repositoryIds.length
						? {
								repositoryIds,
								repositoryAccess,
								priority: Number(el("priority").value),
								publicRepositories: el("public").checked,
								lizardPersonal: el("lizardPersonal").checked,
								primaryLabels: el("primaryLabels").checked,
								boatUsers: el("boatUsers")
									.value.split(",")
									.map((s) => s.trim())
									.filter(Boolean),
								additionalLabels: checked("extras"),
                                tuistProfile: tuistLabel ? {label: tuistLabel, platform: el("tuistPlatform").value} : undefined,
							}
						: null,
				}
			: {}),
		integration: {
			...entry,
			id: entry?.id || selected.provider,
			provider: selected.provider,
			organization: el("org").value.trim() || undefined,
			auth,
			runsOn,
			enabled: el("enabled").checked,
		},
	});
};
el("disconnect").onclick = () => {
	if (
		confirm(
			"Disconnect all " +
				selected.displayName +
				" integrations for this account? New jobs will skip this provider. The GitHub App stays installed.",
		)
	)
		update({ disconnect: selected.provider });
};
el("auth").onchange = extra;
el("size").onchange = () => {
	if (el("size").value) el("runner").value = el("size").value;
	else el("runner").focus();
	match();
};
el("runner").oninput = () => {
	el("size").value = selected.labels.includes(el("runner").value)
		? el("runner").value
		: "";
	match();
};
el("choose").onchange = populate;
el("close").onclick = () => el("panel").close();
el("search").oninput = render;
for (const btn of el("filters").children)
	btn.onclick = () => {
		filter = btn.textContent;
		for (const item of el("filters").children)
			item.setAttribute("aria-pressed", String(btn === item));
		render();
	};
el("login").onclick = async () => {
	el("login").disabled = true;
	try {
		await signIn();
	} catch (err) {
		notice(err.message);
	} finally {
		el("login").disabled = false;
	}
};
el("logout").onclick = async () => {
	try {
		await call("/ci/providers/logout", {});
		await load();
	} catch (err) {
		notice(err.message);
	}
};
render();
load().catch((err) => notice(err.message));
`;
