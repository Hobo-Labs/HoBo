import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";

import {
	parsePrivateRecord,
	parsePrivateRecordList,
	parseSession,
} from "./_generated/cue/data_models/parse.js";
import { FIXTURE_USERS } from "./api.js";

const SESSION_COOKIE = "saas_starter_session";

function callApi(c: Context, path: string, init: RequestInit = {}) {
	const base = process.env.services__api__http__0;
	if (!base) {
		throw new Error(
			"services__api__http__0 missing — camp must inject discovery",
		);
	}
	return fetch(new URL(path, base.endsWith("/") ? base : `${base}/`), {
		...init,
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${getCookie(c, SESSION_COOKIE) ?? ""}`,
		},
	});
}

function page(body: ReturnType<typeof html>) {
	return html`<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<meta name="viewport" content="width=device-width" />
		<title>saas-starter</title>
	</head>
	<body>
		<h1>saas-starter</h1>
		<p data-testid="execution-mode">Local fixture: synthetic users, in-memory records</p>
		${body}
	</body>
</html>`;
}

function refusal(c: Context, message: string, status: 400 | 401 | 404) {
	return c.html(
		page(html`<p role="alert">${message}</p>
		<p><a href="/">Back</a></p>`),
		status,
	);
}

const signInForm = html`<form method="post" action="/sign-in">
			<p>Sign in as a fixture user.</p>
			${FIXTURE_USERS.map(
				(user) => html`<button name="userId" value="${user}">${user}</button> `,
			)}
		</form>`;

export const app = new Hono()
	.get("/", async (c) => {
		const response = await callApi(c, "records");
		if (response.status === 401) return c.html(page(signInForm));
		const { ownerId, records = [] } = parsePrivateRecordList(
			await response.json(),
		);
		return c.html(
			page(html`<p>Signed in as <strong data-testid="user">${ownerId}</strong></p>
		<ul>${records.map(
			(record) =>
				html`<li><a href="/records/${record.id}">${record.text}</a></li>`,
		)}</ul>
		<form method="post" action="/records">
			<label>Private record <input name="text" required /></label>
			<button>Save</button>
		</form>
		<form method="post" action="/sign-out"><button>Sign out</button></form>
		<form method="post" action="/reset"><button>Delete my records and sign out</button></form>`),
		);
	})
	.post("/sign-in", async (c) => {
		const { userId } = await c.req.parseBody();
		const response = await callApi(c, "sessions", {
			method: "POST",
			body: JSON.stringify({ userId }),
		});
		if (!response.ok) return refusal(c, "Choose a fixture user.", 401);
		setCookie(c, SESSION_COOKIE, parseSession(await response.json()).token, {
			httpOnly: true,
			path: "/",
			sameSite: "Strict",
		});
		return c.redirect("/", 303);
	})
	.post("/records", async (c) => {
		const { text } = await c.req.parseBody();
		const response = await callApi(c, "records", {
			method: "POST",
			body: JSON.stringify({ text }),
		});
		if (response.status === 401) return refusal(c, "Sign in first.", 401);
		if (!response.ok) return refusal(c, "Write something to save.", 400);
		return c.redirect("/", 303);
	})
	.get("/records/:id", async (c) => {
		const response = await callApi(
			c,
			`records/${encodeURIComponent(c.req.param("id"))}`,
		);
		if (response.status === 401) return refusal(c, "Sign in first.", 401);
		if (!response.ok) return refusal(c, "Record not found.", 404);
		const record = parsePrivateRecord(await response.json());
		return c.html(
			page(html`<p data-testid="record">${record.text}</p>
		<p><a href="/">Back</a></p>`),
		);
	})
	.post("/sign-out", async (c) => {
		const response = await callApi(c, "sessions", { method: "DELETE" });
		if (!response.ok && response.status !== 401) {
			throw new Error(`sign-out failed with ${response.status}`);
		}
		deleteCookie(c, SESSION_COOKIE, { path: "/" });
		return c.redirect("/", 303);
	})
	.post("/reset", async (c) => {
		const response = await callApi(c, "reset", { method: "POST" });
		if (response.status === 401) return refusal(c, "Sign in first.", 401);
		parsePrivateRecordList(await response.json());
		deleteCookie(c, SESSION_COOKIE, { path: "/" });
		return c.redirect("/", 303);
	});
