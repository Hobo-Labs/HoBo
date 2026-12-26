import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import type { ApplicationStackHost } from "@hobo-labs/platform-sdk/operators";
import {
	type ApplicationAccess,
	type ApplicationAccessOffer,
	type ApplicationAccessReveal,
	accessCommand,
	offersAccess,
} from "./access.js";
import { type ApplicationObserver, readApplication } from "./application.js";
import {
	type ApplicationInstallation,
	type ApplicationInstaller,
	currentInstallation,
	installationCommand,
} from "./installation.js";
import { html } from "./markup.js";
import { operationPage } from "./operations-page.js";
import { signInCode, signInPage } from "./owner-session.js";
import { type ProjectReader, projectOverview } from "./projects.js";

type Argument =
	| string
	| number
	| boolean
	| null
	| Argument[]
	| { readonly [key: string]: Argument };
type Handler = ((
	input: Argument,
) => Promise<{ readonly status: string; readonly reason?: string }>) & {
	readonly stack?: ApplicationStackHost;
	readonly application?: ApplicationObserver;
	readonly actions?: readonly string[];
	readonly installer?: ApplicationInstaller;
	readonly access?: ApplicationAccess;
};
export interface OperationsMount {
	readonly origin?: string;
	redeem?(code: string): Promise<string | undefined>;
	resolve(req: IncomingMessage): Promise<Handler | undefined>;
}

function json(
	res: ServerResponse,
	status: number,
	body:
		| (Awaited<ReturnType<Handler>> & { readonly session?: string })
		| ApplicationAccessOffer
		| ApplicationAccessReveal
		| ApplicationInstallation,
) {
	const encoded = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(encoded);
}

const denied = { status: "denied", reason: "resource_access" };

async function installApplication(run: Handler, body: Argument) {
	if (!run.installer)
		return { code: 409, body: { status: "refused", reason: "unsupported" } };
	if (!(await ownsDeployment(run))) return { code: 403, body: denied };
	const installation = await installationCommand(run.installer, body);
	return installation
		? { code: 200, body: installation }
		: { code: 400, body: { status: "refused", reason: "invalid" } };
}

async function accessReply(
	req: IncomingMessage,
	mount: OperationsMount,
	run: Handler,
	body: Argument,
) {
	if (!run.access)
		return { code: 409, body: { status: "refused", reason: "unsupported" } };
	const command = accessCommand(body);
	if (!command)
		return { code: 400, body: { status: "refused", reason: "invalid" } };
	if (!(await ownsDeployment(run))) return { code: 403, body: denied };
	const answer = await command(run.access);
	const current = await mount.resolve(req);
	if (!current || !(await ownsDeployment(current)))
		return { code: 403, body: denied };
	return isJsonString(answer)
		? { code: 409, body: { status: "refused", reason: answer } }
		: { code: 200, body: answer };
}

function opensFromAnotherSite(req: IncomingMessage) {
	return (
		pagePath(req.url) === "/operations" &&
		req.headers["sec-fetch-mode"] === "navigate" &&
		req.headers["sec-fetch-dest"] === "document"
	);
}

export function pagePath(url: string | undefined) {
	return url?.startsWith("/operations?") ? "/operations" : url;
}

async function confirmReply(run: Handler, body: Argument) {
	const { application } = run;
	if (!application?.confirm)
		return { code: 409, body: { status: "refused", reason: "unsupported" } };
	if (
		!isJsonObject(body) ||
		Object.keys(body).length !== 2 ||
		body.intent !== "confirm" ||
		!isJsonString(body.revision)
	)
		return { code: 400, body: { status: "refused", reason: "invalid" } };
	if (!(await ownsDeployment(run))) return { code: 403, body: denied };
	const seen = observation(await run({ intent: "status" }));
	return seen?.fact.revision === body.revision &&
		(await application.confirm(body.revision))
		? { code: 200, body: { status: "confirmed" } }
		: { code: 409, body: { status: "refused", reason: "stale" } };
}

async function parse(req: IncomingMessage) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.length;
		if (size > 32768) return { oversized: true };
		chunks.push(bytes);
	}
	const body: Argument = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
	);
	return { body };
}

export function observation(result: Awaited<ReturnType<Handler>>) {
	if (
		!("scope" in result) ||
		!("fact" in result) ||
		!isJsonObject(result.scope) ||
		!isJsonObject(result.fact)
	)
		return;
	return { scope: result.scope, fact: result.fact };
}

export async function ownsDeployment(run: Handler) {
	const { status } = await run({ intent: "audit" });
	if (status === "unavailable") throw new Error("Access is unavailable");
	return status === "audited";
}

async function overview(
	req: IncomingMessage,
	projects: ProjectReader | undefined,
	mount: OperationsMount,
	result: Awaited<ReturnType<Handler>>,
) {
	const initial = observation(result);
	if (!initial) return;
	const { scope, fact } = initial;
	const project = projects
		? await projectOverview(projects, req, scope, fact).catch(() => undefined)
		: undefined;
	const check = await mount.resolve(req);
	if (!check) return 403;
	const verified = await check({ intent: "status" });
	if (verified.status === "unavailable") return 503;
	const current = observation(verified);
	if (
		verified.status !== "observed" ||
		!current ||
		!isDeepStrictEqual(current.scope, scope)
	)
		return 403;
	if (
		current.fact.revision !== fact.revision ||
		current.fact.condition !== fact.condition ||
		current.fact.evidenceRef !== fact.evidenceRef ||
		current.fact.rollbackRef !== fact.rollbackRef
	)
		return 409;
	return project?.();
}

export async function operationRoute(
	req: IncomingMessage,
	res: ServerResponse,
	mount: OperationsMount | undefined,
	projects?: ProjectReader,
) {
	res.setHeader("cache-control", "private, no-store");
	res.setHeader("x-content-type-options", "nosniff");
	res.setHeader("referrer-policy", "no-referrer");
	res.setHeader("cross-origin-resource-policy", "same-origin");
	if (!mount)
		return json(res, 404, { status: "refused", reason: "unsupported" });
	const signIn = req.url === "/operations/sign-in";
	if (signIn && !mount.redeem)
		return json(res, 404, { status: "refused", reason: "unsupported" });
	const page =
		pagePath(req.url) === "/operations" || (signIn && req.method === "GET");
	if (req.method !== (page ? "GET" : "POST"))
		return json(res, 405, { status: "refused", reason: "method" });
	try {
		const origin = new URL(
			mount.origin ?? `http://127.0.0.1:${req.socket.localPort}`,
		);
		if (
			req.headers.host !== origin.host ||
			(req.headers.origin !== undefined &&
				req.headers.origin !== origin.origin) ||
			(!page &&
				req.headers.cookie !== undefined &&
				req.headers.origin !== origin.origin) ||
			(req.headers["sec-fetch-site"] !== undefined &&
				!["none", "same-origin"].includes(req.headers["sec-fetch-site"]) &&
				!opensFromAnotherSite(req))
		)
			return json(res, 403, denied);
		if (page) {
			if (signIn) return signInPage(res);
			if (!mount.redeem && !(await mount.resolve(req)))
				return json(res, 403, denied);
			return operationPage(res, mount.redeem !== undefined);
		}
		if (
			req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
			"application/json"
		)
			return json(res, 415, { status: "refused", reason: "content_type" });
		const parsed = await parse(req).catch(() => null);
		if (!parsed)
			return json(res, 400, { status: "refused", reason: "invalid" });
		if (!("body" in parsed) || parsed.body === undefined)
			return json(res, 413, { status: "refused", reason: "size" });
		if (signIn) {
			const code = signInCode(parsed.body);
			const session = code && (await mount.redeem?.(code));
			if (!session) return json(res, 403, denied);
			return json(res, 200, { status: "signed-in", session });
		}
		const run = await mount.resolve(req);
		if (!run) return json(res, 403, denied);
		if (req.url === "/v1/operations/install") {
			const response = await installApplication(run, parsed.body);
			return json(res, response.code, response.body);
		}
		if (req.url === "/v1/operations/access") {
			const response = await accessReply(req, mount, run, parsed.body);
			return json(res, response.code, response.body);
		}
		if (req.url === "/v1/operations/confirm") {
			const response = await confirmReply(run, parsed.body);
			return json(res, response.code, response.body);
		}
		if (req.url === "/v1/operations/stack") {
			const { stackOperation } = await import("./stack.js");
			const response = await stackOperation(req, mount, run, parsed.body);
			return json(res, response.code, response.body);
		}
		if (req.url === "/v1/operations/report") {
			const { reportOperation } = await import("./report.js");
			const response = await reportOperation(req, mount, run, parsed.body);
			return json(res, response.code, response.body);
		}
		const result = await run(parsed.body);
		const status =
			result.status === "denied"
				? 403
				: result.status === "unavailable"
					? 503
					: result.status === "refused"
						? result.reason === "invalid"
							? 400
							: 409
						: 200;
		if (
			req.headers.accept === "text/html" &&
			isJsonObject(parsed.body) &&
			(parsed.body.intent === "diagnose" || parsed.body.intent === "status") &&
			["observed", "diagnosed", "escalate"].includes(result.status)
		) {
			const seen = observation(result);
			const application =
				run.application && seen
					? await readApplication(
							run.application,
							seen.scope,
							seen.fact.revision,
						)
					: undefined;
			if (application === "denied") return json(res, 403, denied);
			const installation =
				run.installer && (await ownsDeployment(run))
					? await currentInstallation(run.installer)
					: undefined;
			const installing =
				installation !== undefined && installation.state !== "installed";
			const project =
				!installing && (projects || run.application)
					? await overview(req, projects, mount, result)
					: undefined;
			if (project === 403) return json(res, 403, denied);
			if (project === 503)
				return json(res, 503, {
					status: "unavailable",
					reason: "refresh_before_retry",
				});
			if (project === 409)
				return json(res, 409, { status: "refused", reason: "stale" });
			const supported = run.application?.support !== undefined;
			const owns =
				supported || run.access
					? await ownsDeployment(run).catch(() => undefined)
					: false;
			if (owns !== undefined)
				res.setHeader(
					"x-hobo-support-report",
					owns && supported ? "available" : "denied",
				);
			const access =
				owns === true &&
				run.access !== undefined &&
				(await offersAccess(run.access));
			if (run.stack) res.setHeader("x-hobo-application-stack", "available");
			res.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-security-policy":
					"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
			});
			const activity =
				project ??
				(installing || (run.application && !projects)
					? ""
					: "<h2>Project activity unavailable</h2><p>Check project access and refresh the Yard inventory for this revision.</p>");
			return res.end(
				`<section data-observation="${html(JSON.stringify({ ...result, application, installation, access, actions: run.actions, confirmable: run.application?.confirm !== undefined, alerting: run.application?.history !== undefined }))}">${activity}</section>`,
			);
		}
		return json(res, status, result);
	} catch {
		return json(res, 503, {
			status: "unavailable",
			reason: "refresh_before_retry",
		});
	}
}
