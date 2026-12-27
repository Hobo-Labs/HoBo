import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	type ConsoleSession,
	type ConsoleSignIn,
	cleared,
	createConsoleSessions,
	type LiveSession,
	SESSION_COOKIE,
	SIGN_IN_COOKIE,
} from "./console-session.js";
import { consoleDocument, consoleHeaders } from "./console-shell.js";
import { type Markup, markup } from "./markup.js";

export type ConsolePath = `/console/${string}`;

export type ConsoleRequest = Readonly<{
	session: ConsoleSession;
	origin: string;
	param(name: string): string;
	query: URLSearchParams;
	form(action: ConsolePath, fields: Markup, className?: "row"): Markup;
}>;

export type ConsoleView = Readonly<{ title: string; body: Markup }>;
export type ConsoleRedirect = Readonly<{ redirect: ConsolePath }>;
type ConsoleAnswer = ConsoleRedirect | ConsoleView;

export type ConsolePage = Readonly<{
	path: ConsolePath;
	navigation?: string;
	tenant?: string;
	maxFormBytes?: number;
	get?(request: ConsoleRequest): Promise<ConsoleView>;
	post?(request: ConsoleRequest, form: URLSearchParams): Promise<ConsoleAnswer>;
}>;

export type ConsoleMount = Readonly<{
	origin: string;
	signIn: ConsoleSignIn;
	pages: readonly ConsolePage[];
	now?: () => number;
	report?: (error: Error) => void;
}>;

export class ConsoleRefusal extends Error {
	readonly status: 400 | 403 | 404 | 405 | 409 | 503;
	readonly back: ConsolePath | undefined;
	constructor(
		status: ConsoleRefusal["status"],
		message: string,
		back?: ConsolePath,
	) {
		super(message);
		this.name = "ConsoleRefusal";
		this.status = status;
		this.back = back;
	}
}

const MAX_FORM_BYTES = 32 * 1024;
export const MAX_PARAMETER_LENGTH = 200;
const PARAMETER = new RegExp(
	`^[^\\p{Cc}\\p{Cs}/]{1,${MAX_PARAMETER_LENGTH}}$`,
	"u",
);
const CSRF_FIELD = "_csrf";
const SUBMISSION_FIELD = "_submission";
const HOME = "/console";
const SIGN_IN = "/console/sign-in";
const CALLBACK = "/console/sign-in/callback";
const SIGN_OUT = "/console/sign-out";
const TENANT = "/console/tenant";
const RESERVED = [HOME, SIGN_IN, SIGN_OUT, TENANT];

const REFUSED = {
	refused: "The sign-in did not finish. Try again.",
	"no-tenant":
		"You signed in, but this console has no account for you. Ask an administrator to add you.",
	full: "Too many people are signed in. Try again later.",
} as const;

function consoleOrigin(origin: string): URL {
	const url = new URL(origin);
	const local = url.protocol === "http:" && url.hostname === "localhost";
	if (url.origin !== origin || (url.protocol !== "https:" && !local))
		throw new Error("The console needs an HTTPS origin");
	return url;
}

function decoded(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return "";
	}
}

function matcher(page: ConsolePage) {
	const parts = page.path.split("/");
	return (path: string): ReadonlyMap<string, string> | undefined => {
		const given = path.split("/");
		if (given.length !== parts.length) return undefined;
		const params = new Map<string, string>();
		for (const [index, part] of parts.entries()) {
			const value = given[index] ?? "";
			if (!part.startsWith(":")) {
				if (part !== value) return undefined;
				continue;
			}
			const text = decoded(value);
			if (!PARAMETER.test(text)) return undefined;
			params.set(part.slice(1), text);
		}
		return params;
	};
}

function send(
	res: ServerResponse,
	status: number,
	page: Parameters<typeof consoleDocument>[0],
) {
	res.writeHead(status, consoleHeaders).end(consoleDocument(page));
}

function redirect(
	res: ServerResponse,
	location: string,
	cookies: readonly string[] = [],
) {
	res
		.writeHead(303, {
			...consoleHeaders,
			location,
			...(cookies.length > 0 ? { "set-cookie": [...cookies] } : undefined),
		})
		.end();
}

function createSubmissions() {
	const latest = new WeakMap<
		object,
		Readonly<{ digest: string; answer: Promise<ConsoleAnswer> }>
	>();
	return {
		answerOnce(
			{ held }: LiveSession,
			url: URL,
			body: Uint8Array,
			act: () => Promise<ConsoleAnswer>,
		): Promise<ConsoleAnswer> {
			const digest = createHash("sha256")
				.update(`${url.pathname}${url.search}\n`)
				.update(body)
				.digest("base64url");
			const last = latest.get(held);
			if (last?.digest === digest) return last.answer;
			const submission = { digest, answer: act() };
			latest.set(held, submission);
			submission.answer.catch(() => {
				if (latest.get(held) === submission) latest.delete(held);
			});
			return submission.answer;
		},
	};
}

export function createConsoleListener(
	mount: ConsoleMount,
	read: (
		req: IncomingMessage,
		limit: number,
	) => Promise<Uint8Array | undefined>,
) {
	const { host, origin } = consoleOrigin(mount.origin);
	const { providers } = mount.signIn;
	const sessions = createConsoleSessions(
		mount.signIn,
		`${origin}${CALLBACK}`,
		mount.now ?? Date.now,
	);
	const submissions = createSubmissions();
	const precedence = ({ path }: ConsolePage) =>
		path
			.split("/")
			.map((part) => (part.startsWith(":") ? "1" : "0"))
			.join("");
	const pages = [...mount.pages]
		.sort((a, b) => precedence(a).localeCompare(precedence(b)))
		.map((page) => ({ page, match: matcher(page) }));
	const paths = mount.pages.map(({ path }) => path.replace(/:[^/]+/gu, ":"));
	if (
		new Set(paths).size !== paths.length ||
		paths.some((path) =>
			RESERVED.some(
				(taken) =>
					path === taken || (taken !== HOME && path.startsWith(`${taken}/`)),
			),
		)
	)
		throw new Error("Two console pages have the same path");
	const ids = providers.map(({ id }) => id);
	if (
		new Set(ids).size !== ids.length ||
		ids.some((id) => id === "callback" || !/^[a-z0-9-]{1,40}$/u.test(id))
	)
		throw new Error("Each sign-in provider needs its own short name");

	const serves = (
		{ tenant }: ConsolePage,
		{ session }: Pick<LiveSession, "session">,
	) => tenant === undefined || tenant === session.tenant;

	const crossSite = (req: IncomingMessage) => {
		const site = req.headers["sec-fetch-site"];
		return (
			req.headers.origin !== origin ||
			(site !== undefined && site !== "same-origin")
		);
	};

	const form =
		(csrf: string): ConsoleRequest["form"] =>
		(action, fields, className) =>
			markup`<form method="post" action="${action}" class="${className}"><input type="hidden" name="${CSRF_FIELD}" value="${csrf}">${fields}</form>`;

	const numberedForm =
		(csrf: string): ConsoleRequest["form"] =>
		(action, fields, className) =>
			form(csrf)(
				action,
				markup`<input type="hidden" name="${SUBMISSION_FIELD}" value="${randomBytes(16).toString("base64url")}">${fields}`,
				className,
			);

	function frame(live: LiveSession, path: string) {
		const { session, tenants, csrf } = live;
		const choices = tenants.map((tenant) =>
			tenant === session.tenant
				? markup`<option selected>${tenant}</option>`
				: markup`<option>${tenant}</option>`,
		);
		const account =
			choices.length > 1
				? form(csrf)(
						TENANT,
						markup`<label>Account<select name="tenant">${choices}</select></label><button>Switch account</button>`,
						"row",
					)
				: markup`<span class="mute">${session.tenant}</span>`;
		return {
			navigation: mount.pages.flatMap((page) =>
				page.navigation === undefined || !serves(page, live)
					? []
					: [
							{
								label: page.navigation,
								path: page.path,
								current: path === page.path || path.startsWith(`${page.path}/`),
							},
						],
			),
			account: markup`<div>${account}${form(csrf)(SIGN_OUT, markup`<button>Sign out</button>`)}</div>`,
		};
	}

	function signInPage(res: ServerResponse, status: number, alert?: string) {
		const choices = providers.map(
			({ id }) =>
				markup`<li><a class="primary" href="${`${SIGN_IN}/${id}`}">Continue with ${id}</a></li>`,
		);
		send(res, status, {
			title: "Sign in",
			body: markup`${alert === undefined ? undefined : markup`<p class="alert" role="alert">${alert}</p>`}<p>Sign in to see your organizations.</p><ul class="list">${choices}</ul>`,
		});
	}

	async function signInRoute(
		req: IncomingMessage,
		res: ServerResponse,
		url: URL,
	) {
		if (url.pathname === SIGN_IN) return signInPage(res, 200);
		if (url.pathname === CALLBACK) {
			const outcome = await sessions.complete(req, url.searchParams);
			if (outcome.ok)
				return redirect(res, HOME, [outcome.cookie, cleared(SIGN_IN_COOKIE)]);
			res.setHeader("set-cookie", cleared(SIGN_IN_COOKIE));
			return signInPage(
				res,
				outcome.reason === "full" ? 503 : 403,
				REFUSED[outcome.reason],
			);
		}
		const begun = await sessions.begin(url.pathname.slice(SIGN_IN.length + 1));
		if (begun === undefined)
			throw new ConsoleRefusal(404, "This page does not exist.");
		redirect(res, begun.url, [begun.cookie]);
	}

	const signedOut = (res: ServerResponse) =>
		signInPage(res, 401, "You are signed out. Sign in again.");

	function find(url: URL, live: LiveSession) {
		for (const { page, match } of pages) {
			const params = match(url.pathname);
			if (params === undefined || !serves(page, live)) continue;
			const { session, csrf } = live;
			const request: ConsoleRequest = {
				session,
				origin,
				param(name) {
					const value = params.get(name);
					if (value === undefined)
						throw new Error(`${page.path} has no parameter ${name}`);
					return value;
				},
				query: url.searchParams,
				form: numberedForm(csrf),
			};
			return { page, request };
		}
		throw new ConsoleRefusal(404, "This page does not exist.");
	}

	async function change(req: IncomingMessage, res: ServerResponse, url: URL) {
		if (crossSite(req))
			throw new ConsoleRefusal(403, "This request came from another site.");
		if (
			req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
			"application/x-www-form-urlencoded"
		)
			throw new ConsoleRefusal(400, "Send this change as a form.");
		const limit =
			pages.find(({ match }) => match(url.pathname))?.page.maxFormBytes ??
			MAX_FORM_BYTES;
		const body = await read(req, limit);
		const live = await sessions.resolve(req);
		if (live === undefined) return signedOut(res);
		if (body === undefined)
			throw new ConsoleRefusal(
				400,
				`That form is too large. The limit is ${limit / 1024} KiB.`,
			);
		const fields = new URLSearchParams(Buffer.from(body).toString("utf8"));
		if (!constantTimeEqual(fields.get(CSRF_FIELD) ?? "", live.csrf))
			throw new ConsoleRefusal(
				403,
				"This form is out of date. Go back, reload the page and try again.",
			);
		fields.delete(CSRF_FIELD);
		if (url.pathname === SIGN_OUT) {
			live.end();
			return redirect(res, SIGN_IN, [cleared(SESSION_COOKIE)]);
		}
		if (url.pathname === TENANT) {
			if (!live.choose(fields.get("tenant") ?? ""))
				throw new ConsoleRefusal(404, "You have no such account.");
			return redirect(res, HOME);
		}
		const { page, request } = find(url, live);
		const { post } = page;
		if (post === undefined)
			throw new ConsoleRefusal(405, "This page accepts no changes.");
		const numbered = fields.has(SUBMISSION_FIELD);
		fields.delete(SUBMISSION_FIELD);
		const act = () => post(request, fields);
		const answer = await (numbered
			? submissions.answerOnce(live, url, body, act)
			: act());
		if (!("redirect" in answer))
			return send(res, 200, { ...frame(live, url.pathname), ...answer });
		const next = new URL(answer.redirect, origin);
		redirect(res, `${next.pathname}${next.search}`);
	}

	async function show(res: ServerResponse, url: URL, live: LiveSession) {
		const around = frame(live, url.pathname);
		if (url.pathname === HOME) {
			const [first] = around.navigation;
			return first === undefined
				? send(res, 200, {
						...around,
						title: "Console",
						body: markup`<p>This console has no pages yet.</p>`,
					})
				: redirect(res, first.path);
		}
		const { page, request } = find(url, live);
		if (page.get === undefined)
			throw new ConsoleRefusal(405, "This address only accepts changes.");
		send(res, 200, { ...around, ...(await page.get(request)) });
	}

	function refuse(
		res: ServerResponse,
		error: Error,
		around?: ReturnType<typeof frame>,
	) {
		const known = error instanceof ConsoleRefusal ? error : undefined;
		if (known === undefined) mount.report?.(error);
		send(res, known?.status ?? 500, {
			...around,
			title: known?.status === 404 ? "Not found" : "That did not work",
			body: markup`<p class="alert" role="alert">${known?.message ?? "Something went wrong here. Try again."}</p><p><a href="${known?.back ?? HOME}">Go back</a></p>`,
		});
	}

	return async (req: IncomingMessage, res: ServerResponse) => {
		let around: ReturnType<typeof frame> | undefined;
		try {
			const url = URL.parse(req.url ?? "", origin);
			const reading = req.method === "GET" || req.method === "HEAD";
			if (req.headers.host !== host || url?.origin !== origin)
				throw new ConsoleRefusal(400, "That address is not valid.");
			if (!reading && req.method !== "POST")
				throw new ConsoleRefusal(405, "That method is not supported.");
			if (reading && url.pathname === "/") redirect(res, HOME);
			else if (
				reading &&
				(url.pathname === SIGN_IN || url.pathname.startsWith(`${SIGN_IN}/`))
			)
				await signInRoute(req, res, url);
			else {
				const live = await sessions.resolve(req);
				if (live === undefined) {
					if (reading) redirect(res, SIGN_IN);
					else signedOut(res);
				} else {
					around = frame(live, url.pathname);
					await (reading ? show(res, url, live) : change(req, res, url));
				}
			}
		} catch (error) {
			refuse(
				res,
				error instanceof Error ? error : new Error(String(error)),
				around,
			);
		} finally {
			if (!req.complete) req.resume();
		}
	};
}
