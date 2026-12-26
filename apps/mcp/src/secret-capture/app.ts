import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { collectUnique } from "@hobo/core/collect-unique";
import type { JsonObject, JsonValue } from "@hobo-labs/core/json";
import { isJsonObject, isJsonString } from "@hobo-labs/core/json-value";
import { appOnlyTool, type McpToolDefinition } from "../app-only-tool.js";
import {
	type SecretCaptureCode,
	SecretCaptureError,
	SecretStoreConnectorError,
} from "./errors.js";
import {
	authorizeForm,
	type FormAuthority,
	FormGrant,
	type FormToken,
} from "./form-token.js";
import {
	renderSecretCaptureHtml,
	SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY,
	type SecretCapturePageTicket,
} from "./html.js";
import {
	type LoopbackAnswer,
	type LoopbackCapturePage,
	startLoopbackCapturePage,
} from "./loopback.js";
import { type OpenOwnerPage, OwnerPage } from "./owner-page.js";
import {
	type CaptureKeyPair,
	type CapturePublicKey,
	createCaptureKeyPair,
	parseSealedSecret,
} from "./seal.js";
import {
	isSecretCaptureName,
	type ParsedSecretCaptureSpec,
	type SecretCaptureTarget,
} from "./spec.js";
import { CapturedSecret } from "./value.js";

// public-contract: the MCP Apps extension id this server negotiates.
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui";
// public-contract: the MIME type of an MCP App HTML resource.
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
// public-contract: the MCP Apps spec revision the form speaks.
export const MCP_APPS_SPEC_VERSION = "2026-01-26";
// public-contract: the capture form's resource.
export const SECRET_CAPTURE_RESOURCE_URI = "ui://hobo/secret-capture";
// public-contract: the model-visible tool that opens a capture.
export const CAPTURE_SECRET_TOOL = "capture_secret";
// public-contract: the app-only tool the form submits through.
export const SUBMIT_SECRET_VALUE_TOOL = "submit_secret_value";
// public-contract: the model-visible tool that reads a capture's state.
export const SECRET_CAPTURE_STATUS_TOOL = "secret_capture_status";
// public-contract: the model-visible tool that ends captures and the writer session.
export const END_SECRET_CAPTURE_TOOL = "end_secret_capture";
// public-contract: the JSON-RPC error code of URLElicitationRequiredError (MCP 2025-11-25).
export const URL_ELICITATION_REQUIRED = -32042;
// public-contract: the schema version of secret-capture events.
export const SECRET_CAPTURE_EVENTS_SCHEMA_VERSION = "hobo.secret-capture/v1";

export const SECRET_CAPTURE_TOOL_NAMES: readonly string[] = Object.freeze([
	CAPTURE_SECRET_TOOL,
	SUBMIT_SECRET_VALUE_TOOL,
	SECRET_CAPTURE_STATUS_TOOL,
	END_SECRET_CAPTURE_TOOL,
]);

export type SecretCaptureChannel =
	| "mcp-app"
	| "url-elicitation"
	| "loopback-page"
	/** The host's own elicitation form (a remote box whose host has no MCP Apps). */
	| "form-elicitation";
type TicketState =
	| "awaiting-owner"
	| "stored"
	| "authorized"
	| "expired"
	| "closed";

/** What the host can do, read from its `initialize` capabilities. */
export type SecretCaptureHostSupport = Readonly<{
	apps: boolean;
	/** The host renders `elicitation/create` forms (MCP 2025-06-18 `{}`, or `{ form }`). */
	formElicitation: boolean;
	urlElicitation: boolean;
}>;

export const NO_HOST_SUPPORT: SecretCaptureHostSupport = Object.freeze({
	apps: false,
	formElicitation: false,
	urlElicitation: false,
});

function objectAt(
	value: JsonValue | undefined,
	key: string,
): JsonValue | undefined {
	return isJsonObject(value) ? value[key] : undefined;
}

/** Read the client's `initialize` capabilities. Anything malformed means "no". */
export function negotiateSecretCaptureSupport(
	capabilities: JsonValue | undefined,
): SecretCaptureHostSupport {
	const ui = objectAt(
		objectAt(capabilities, "extensions"),
		MCP_APPS_EXTENSION_ID,
	);
	const mimeTypes = objectAt(ui, "mimeTypes");
	const apps =
		Array.isArray(mimeTypes) && mimeTypes.some((m) => m === MCP_APP_MIME_TYPE);
	const elicitation = objectAt(capabilities, "elicitation");
	const urlElicitation = isJsonObject(objectAt(elicitation, "url"));
	// `{}` (2025-06-18) or `{ form: {} }` (2025-11-25) both mean form mode.
	const formElicitation =
		isJsonObject(elicitation) &&
		(Object.keys(elicitation).length === 0 ||
			isJsonObject(objectAt(elicitation, "form")));
	return Object.freeze({ apps, formElicitation, urlElicitation });
}

/** Whether a store is bound and whether this process may write to it now. */
export type SecretStoreStatus =
	| Readonly<{ connected: false; reason: string; nextStep: string }>
	| Readonly<{
			connected: true;
			storeRef: string;
			bindingId?: symbol;
			writable: boolean;
			/** The spec that authorizes writes, when they are not authorized yet. */
			writerSpec: string;
	  }>;

export interface SecretStoreConnector {
	status(): Promise<SecretStoreStatus>;
	authorizeWriter(input: {
		readonly clientId: string;
		readonly bindingId?: symbol;
		readonly secret: CapturedSecret;
	}): Promise<Readonly<{ ref: string; expiresAt: string }>>;
	/** Write one value; resolve to the entry's reference. */
	store(
		target: Exclude<SecretCaptureTarget, "writer">,
		secret: CapturedSecret,
		bindingId?: symbol,
	): Promise<Readonly<{ ref: string }>>;
	/** End the writer session (revoke what it obtained). Idempotent. */
	endWriterSession(): Promise<"ended" | "none">;
}

export type SecretCaptureEventType =
	| "secret.CaptureOpened"
	| "secret.CaptureStored"
	| "secret.CaptureAuthorized"
	| "secret.CaptureRejected"
	| "secret.CaptureRefused"
	| "secret.CaptureExpired"
	| "secret.CaptureClosed";

export type SecretCaptureEvent = Readonly<{
	schemaVersion: typeof SECRET_CAPTURE_EVENTS_SCHEMA_VERSION;
	type: SecretCaptureEventType;
	seq: number;
	time: string;
	ticketId?: string;
	name?: string;
	target?: SecretCaptureTarget;
	channel?: SecretCaptureChannel;
	code?: string;
}>;

/** An MCP tool as `tools/list` lists it. */
export type SecretCaptureToolDefinition = McpToolDefinition;

/** An MCP `CallToolResult`. */
export type SecretCaptureToolResult = Readonly<{
	content: readonly Readonly<{ type: "text"; text: string }>[];
	structuredContent: JsonValue;
	isError: boolean;
	_meta?: JsonObject;
}>;

/** A tool call either answers, or is a JSON-RPC error (URL elicitation). */
export type SecretCaptureOutcome =
	| Readonly<{ kind: "result"; result: SecretCaptureToolResult }>
	| Readonly<{
			kind: "error";
			error: Readonly<{ code: number; message: string; data: JsonValue }>;
	  }>;

export interface SecretCaptureApp {
	/** The tools for this host: the app-only submit tool only when it negotiated MCP Apps. */
	tools(
		support: SecretCaptureHostSupport,
	): readonly SecretCaptureToolDefinition[];
	/** The UI resource, listed only for an MCP Apps host. */
	resources(support: SecretCaptureHostSupport): readonly JsonValue[];
	readResource(uri: string): JsonValue | undefined;
	handles(tool: string): boolean;
	callTool(
		tool: string,
		args: JsonValue | undefined,
		support: SecretCaptureHostSupport,
	): Promise<SecretCaptureOutcome>;
	/** The facts so far (bounded), for audit and tests. */
	events(): readonly SecretCaptureEvent[];
	/** Close every open capture, end the writer session, stop the page. */
	close(): Promise<void>;
}

export type CreateSecretCaptureAppOptions = Readonly<{
	specs: readonly ParsedSecretCaptureSpec[];
	connector: SecretStoreConnector;
	now?: () => number;
	/** How long a capture stays open. Default 10 minutes. */
	ttlMs?: number;
	/** Open captures at once. Default 8. */
	maxOpen?: number;
	/** Failed submissions before a capture closes. Default 5. */
	maxAttempts?: number;
	onEvent?: (event: SecretCaptureEvent) => void;
	/** Server-to-client notifications (`notifications/elicitation/complete`). */
	notify?: (method: string, params: JsonValue) => void;
	/**
	 * Receives a `handoff` capture: the value goes to the ceremony running in
	 * this process, in memory, and to no store. Without it, a handoff spec is
	 * refused.
	 */
	handoff?: (secret: CapturedSecret) => Promise<void>;
	handoffFor?: (name: string) =>
		| Readonly<{
				held: () => boolean;
				receive: (secret: CapturedSecret) => Promise<void>;
				link: () => Readonly<{ url: string; message: string }> | undefined;
				cancel: () => void;
		  }>
		| undefined;
	onEnd?: () => void;
	/**
	 * Whether a handed-over value is still waiting for its run. A hand-over
	 * the run has taken is spent: asked for again, the owner gets a new form,
	 * not the old "stored" answer. Without it, a hand-over is always spent.
	 */
	handoffHeld?: (name: string) => boolean;
	remote?: boolean;
	/**
	 * The link the waiting run gave for a value (a sign-in to complete before
	 * there is anything to paste). The owner gets it before any form: the
	 * host's own link prompt (URL-mode elicitation) where it has one.
	 */
	linkFor?: (
		name: string,
	) => Readonly<{ url: string; message: string }> | undefined;
	openOwnerPage?: OpenOwnerPage;
	/** Ask the host for a form (`elicitation/create`), answered by the owner. */
	elicit?: (params: JsonObject) => Promise<JsonValue | undefined>;
}>;

type Ticket = {
	readonly id: string;
	readonly spec: ParsedSecretCaptureSpec;
	readonly channel: SecretCaptureChannel;
	readonly openedAtMs: number;
	readonly expiresAtMs: number;
	readonly writerClientId: string | undefined;
	readonly bindingId: string | symbol | undefined;
	readonly handoff: ReturnType<
		NonNullable<CreateSecretCaptureAppOptions["handoffFor"]>
	>;
	state: TicketState;
	keys: CaptureKeyPair | undefined;
	readonly publicKey: CapturePublicKey;
	readonly form: FormGrant;
	page: OwnerPage | undefined;
	pageServed: boolean;
	attempts: number;
	writeUnconfirmed?: boolean;
	delivering: boolean;
};

const TICKET_ID = /^cap_[A-Za-z0-9_-]{22}$/u;

type FormAnswer =
	| Readonly<{ action: "accept"; value: string }>
	| Readonly<{ action: "decline" | "cancel" | "unanswered" }>;

/** The host's answer to `elicitation/create`, parsed where it enters. */
/**
 * A link as a form field of its own: prefilled with the address and marked
 * as a link (`format: "uri"`), so the owner can open or copy it from the
 * field, and a host can make it clickable. Never only in a form's text.
 */
export function linkField(url: string, title: string) {
	return {
		type: "string",
		format: "uri",
		title,
		default: url,
		description: "Open this link, or copy it.",
	} as const;
}

function parseFormAnswer(answer: JsonValue | undefined): FormAnswer {
	const action = objectAt(answer, "action");
	const value = objectAt(objectAt(answer, "content"), "value");
	if (action === "accept" && isJsonString(value))
		return { action: "accept", value };
	return action === "decline" || action === "cancel"
		? { action }
		: { action: "unanswered" };
}

const CLIENT_ID = /^[A-Za-z0-9-]{1,64}$/u;
const MAX_EVENTS = 1000;

/** A refusal as the agent sees it (`#SecretCaptureRefusal`). */
type RefusalView = {
	code: string;
	message: string;
	nextStep?: string;
	name?: string;
	hostSupport?: SecretCaptureHostSupport;
};

/** A ticket as the agent sees it (`#SecretCaptureTicket`). */
type TicketView = {
	ticketId: string;
	name: string;
	target: SecretCaptureTarget;
	channel: SecretCaptureChannel;
	state: TicketState;
	openedAt: string;
	expiresAt: string;
	label: string;
	purpose: string;
	charset: string;
	maxBytes: number;
	/** What this host can show the owner, so the agent never guesses. */
	hostSupport?: SecretCaptureHostSupport;
};

function refusalResult(
	error: SecretCaptureError,
	name?: string,
): SecretCaptureToolResult {
	const refusal: RefusalView = { code: error.code, message: error.message };
	if (error.nextStep !== undefined) refusal.nextStep = error.nextStep;
	if (name !== undefined) refusal.name = name;
	return {
		content: [
			{
				type: "text",
				text: `${error.code}: ${error.message}${
					error.nextStep === undefined ? "" : ` Next: ${error.nextStep}`
				}`,
			},
		],
		structuredContent: refusal,
		isError: true,
	};
}

/** A capture's result says what the host can show the owner, so the agent never guesses. */
function withHostSupport(
	tool: string,
	outcome: SecretCaptureOutcome,
	support: SecretCaptureHostSupport,
): SecretCaptureOutcome {
	if (tool !== CAPTURE_SECRET_TOOL || outcome.kind !== "result") return outcome;
	const structured = outcome.result.structuredContent;
	return {
		kind: "result",
		result: {
			...outcome.result,
			structuredContent: isJsonObject(structured)
				? { ...structured, hostSupport: { ...support } }
				: structured,
		},
	};
}

function stringArg(
	args: JsonValue | undefined,
	key: string,
): string | undefined {
	const value = objectAt(args, key);
	return isJsonString(value) ? value : undefined;
}

function specsByName(
	specs: readonly ParsedSecretCaptureSpec[],
): ReadonlyMap<string, ParsedSecretCaptureSpec> {
	const collected = collectUnique(
		specs,
		(spec) => spec.name,
		(first, second) => isDeepStrictEqual(first, second),
	);
	if (collected.kind === "conflict")
		throw new SecretCaptureError(
			"SECRET_CAPTURE_INVALID_INPUT",
			`two different secret capture specs share the name ${collected.error.key}`,
		);
	return collected.entries;
}

export function createSecretCaptureApp(
	options: CreateSecretCaptureAppOptions,
): SecretCaptureApp {
	const now = options.now ?? Date.now;
	const ttlMs = options.ttlMs ?? 10 * 60_000;
	const maxOpen = options.maxOpen ?? 8;
	const maxAttempts = options.maxAttempts ?? 5;
	const specs = specsByName(options.specs);
	const writerSpecs = options.specs.filter((spec) => spec.target === "writer");
	const tickets = new Map<string, Ticket>();
	const log: SecretCaptureEvent[] = [];
	const rounds = new Map<string, Promise<void>>();
	let endings = 0;
	let seq = 0;
	let page: Promise<LoopbackCapturePage> | undefined;

	function emit(
		type: SecretCaptureEventType,
		fields: Omit<SecretCaptureEvent, "schemaVersion" | "type" | "seq" | "time">,
	): void {
		seq += 1;
		const event: SecretCaptureEvent = Object.freeze({
			schemaVersion: SECRET_CAPTURE_EVENTS_SCHEMA_VERSION,
			type,
			seq,
			time: new Date(now()).toISOString(),
			...fields,
		});
		log.push(event);
		if (log.length > MAX_EVENTS) log.shift();
		try {
			options.onEvent?.(event);
		} catch {
			// An audit sink's failure does not change the capture.
		}
	}

	function ticketFields(ticket: Ticket) {
		return {
			ticketId: ticket.id,
			name: ticket.spec.name,
			target: ticket.spec.target,
			channel: ticket.channel,
		};
	}

	function shut(
		ticket: Ticket,
		state: TicketState,
		cancelHandoff = true,
	): void {
		const cancel =
			cancelHandoff &&
			ticket.state === "awaiting-owner" &&
			(state === "closed" || state === "expired")
				? ticket.handoff?.cancel
				: undefined;
		ticket.state = state;
		ticket.keys?.destroy();
		ticket.keys = undefined;
		ticket.form.revoke();
		try {
			cancel?.();
		} catch {
			return;
		}
	}

	function sweep(): void {
		const at = now();
		for (const ticket of tickets.values())
			if (ticket.state === "awaiting-owner" && at >= ticket.expiresAtMs) {
				shut(ticket, "expired");
				emit("secret.CaptureExpired", ticketFields(ticket));
			}
	}

	function view(ticket: Ticket): TicketView {
		return {
			ticketId: ticket.id,
			name: ticket.spec.name,
			target: ticket.spec.target,
			channel: ticket.channel,
			state: ticket.state,
			openedAt: new Date(ticket.openedAtMs).toISOString(),
			expiresAt: new Date(ticket.expiresAtMs).toISOString(),
			label: ticket.spec.label,
			purpose: ticket.spec.purpose,
			charset: ticket.spec.charset,
			maxBytes: ticket.spec.maxBytes,
		};
	}

	function pageTicket(ticket: Ticket): SecretCapturePageTicket {
		return {
			ticketId: ticket.id,
			name: ticket.spec.name,
			target: ticket.spec.target,
			label: ticket.spec.label,
			purpose: ticket.spec.purpose,
			charset: ticket.spec.charset,
			maxBytes: ticket.spec.maxBytes,
			expiresAt: new Date(ticket.expiresAtMs).toISOString(),
			key: { ...ticket.publicKey },
		};
	}

	function openTicket(id: string): Ticket | undefined {
		sweep();
		const ticket = tickets.get(id);
		return ticket?.state === "awaiting-owner" ? ticket : undefined;
	}

	function loopback(): Promise<LoopbackCapturePage> {
		page ??= startLoopbackCapturePage({
			page(id, nonce) {
				const ticket = openTicket(id);
				if (ticket === undefined || ticket.channel === "mcp-app")
					return undefined;
				ticket.pageServed = true;
				return renderSecretCaptureHtml({
					mode: "loopback",
					nonce,
					ticket: pageTicket(ticket),
				});
			},
			takeAddress(launchCode) {
				sweep();
				for (const ticket of tickets.values()) {
					if (ticket.state !== "awaiting-owner") continue;
					const address = ticket.page?.takeAddress(launchCode);
					if (address !== undefined) return address;
				}
				return undefined;
			},
			async submit(id, token, sealed): Promise<LoopbackAnswer> {
				const ticket = openTicket(id);
				const authority =
					ticket === undefined || ticket.channel === "mcp-app"
						? undefined
						: authorizeForm(ticket, token);
				if (authority === undefined)
					return {
						status: 404,
						body: {
							code: "SECRET_CAPTURE_UNKNOWN_TICKET",
							message:
								"This capture is closed or this page is not the one it opened.",
						},
					};
				const outcome = await submit(authority, sealed);
				return {
					status: outcome.isError ? 422 : 200,
					body: outcome.structuredContent,
				};
			},
		});
		return page;
	}

	function channelsFor(
		support: SecretCaptureHostSupport,
		requested: "auto" | "loopback-page",
	): readonly SecretCaptureChannel[] {
		if (support.apps && requested === "auto") return ["mcp-app"];
		const form: readonly SecretCaptureChannel[] =
			support.formElicitation && options.elicit !== undefined
				? ["form-elicitation"]
				: [];
		if (options.remote === true) return form;
		const browser: readonly SecretCaptureChannel[] =
			options.openOwnerPage === undefined ? [] : ["loopback-page"];
		const link: readonly SecretCaptureChannel[] = support.urlElicitation
			? ["url-elicitation"]
			: [];
		return requested === "loopback-page"
			? [...browser, ...link, ...form]
			: [...link, ...browser, ...form];
	}

	function refuseNoPage(
		spec: ParsedSecretCaptureSpec,
		support: SecretCaptureHostSupport,
	): never {
		throw new SecretCaptureError(
			"SECRET_CAPTURE_NO_OWNER_FORM",
			`${
				options.openOwnerPage === undefined
					? "This server has no way to open a browser on this machine"
					: "No browser opened on this machine"
			}, and this host shows no elicitation, so the local page cannot take ${spec.name}.`,
			support.apps
				? `Call ${CAPTURE_SECRET_TOOL} again with channel auto: this host shows HoBo's own form.`
				: "Do not ask for it in the chat. Run the ceremony from a host that shows MCP Apps or elicitation forms (Claude Code, Claude Desktop, VS Code).",
		);
	}

	function refuseNoForm(spec: ParsedSecretCaptureSpec): never {
		throw new SecretCaptureError(
			"SECRET_CAPTURE_NO_OWNER_FORM",
			`The owner is not at this machine, and this host shows neither HoBo's form (MCP Apps) nor its own elicitation form, so nothing can take ${spec.name} from them safely.`,
			"Do not send the owner to a page, a preview or the chat for it. Tell them this host cannot collect it, and run the ceremony from a host that shows MCP Apps or elicitation forms (Claude Code, Claude Desktop, VS Code).",
		);
	}

	/**
	 * The host's own form: one field, for this value only. What the owner
	 * types goes from the host to this process in the elicitation answer,
	 * never through a tool result, the chat or the model. A value of the
	 * wrong shape is asked again with the reason (never the value).
	 */
	async function askInForm(
		ticket: Ticket,
		link?: Readonly<{ url: string; message: string }>,
	): Promise<SecretCaptureToolResult> {
		const elicit = options.elicit;
		let problem: string | undefined;
		while (ticket.state === "awaiting-owner") {
			// One line (no line breaks: a host showed forms with one line and
			// not the ones with several); the link, when the value comes from
			// one, as its own field, prefilled and marked as a link.
			const said =
				problem === undefined ? ticket.spec.purpose : `${problem} Try again.`;
			const response = await (
				elicit?.({
					mode: "form",
					message: link === undefined ? said : `${link.message} — ${said}`,
					requestedSchema: {
						type: "object",
						properties: {
							...(link === undefined
								? undefined
								: { link: linkField(link.url, "Link to open") }),
							value: {
								type: "string",
								title: ticket.spec.label,
								minLength: ticket.spec.minBytes,
								maxLength: ticket.spec.maxBytes,
							},
						},
						required: ["value"],
					},
				}) ?? Promise.resolve(undefined)
			).catch(() => undefined);
			sweep();
			if (ticket.state !== "awaiting-owner")
				throw new SecretCaptureError(
					"SECRET_CAPTURE_CLOSED",
					`${ticket.spec.name}'s capture is closed.`,
				);
			const answer = parseFormAnswer(response);
			// Withdrawn, not answered: the host cancelled the call that asked.
			if (answer.action === "unanswered") {
				shut(ticket, "closed");
				emit("secret.CaptureClosed", ticketFields(ticket));
				throw new SecretCaptureError(
					"SECRET_CAPTURE_NOT_ANSWERED",
					"The host closed the form before the owner answered; nothing was captured.",
					`Once the owner is ready, call ${CAPTURE_SECRET_TOOL} again: a fresh form opens.`,
				);
			}
			if (answer.action !== "accept") {
				shut(ticket, "closed");
				emit("secret.CaptureClosed", ticketFields(ticket));
				throw new SecretCaptureError(
					"SECRET_CAPTURE_DECLINED",
					`The owner ${answer.action === "decline" ? "declined" : "closed"} the form; ${ticket.spec.name} was not captured.`,
					`Ask again with ${CAPTURE_SECRET_TOOL} when they are ready.`,
				);
			}
			let secret: CapturedSecret;
			try {
				secret = CapturedSecret.parse(ticket.spec, answer.value);
			} catch (error) {
				if (!(error instanceof SecretCaptureError)) throw error;
				const refused = failed(
					ticket,
					error,
					"secret.CaptureRejected",
					error.code,
				);
				if (ticket.state !== "awaiting-owner") return refused;
				problem = error.message;
				continue;
			}
			return deliver(ticket, secret);
		}
		throw new SecretCaptureError(
			"SECRET_CAPTURE_CLOSED",
			`${ticket.spec.name}'s capture is closed.`,
		);
	}

	async function checkStore(
		spec: ParsedSecretCaptureSpec,
	): Promise<
		| Extract<SecretStoreStatus, { connected: true }>
		| SecretCaptureError
		| undefined
	> {
		if (spec.target === "handoff")
			return options.handoff === undefined && options.handoffFor === undefined
				? new SecretCaptureError(
						"SECRET_STORE_NOT_CONNECTED",
						`Nothing in this process is waiting for ${spec.name}.`,
						"Run the ceremony that asks for it through this MCP server first.",
					)
				: undefined;
		const status = await options.connector.status();
		if (status.connected === false)
			return new SecretCaptureError(
				"SECRET_STORE_NOT_CONNECTED",
				`No secret store is connected (${status.reason}), so ${spec.name} has nowhere to go.`,
				status.nextStep ??
					"Start HoBo's private owner setup for the selected store.",
			);
		if (spec.target !== "writer" && !status.writable)
			return new SecretCaptureError(
				"SECRET_STORE_WRITER_REQUIRED",
				"A secret store is configured, but this session may not write to it yet.",
				`Call ${CAPTURE_SECRET_TOOL} with name ${status.writerSpec} and writerClientId (the writer identity's Client ID) first; the owner enters its one-use client secret in the same kind of form.`,
			);
		return status;
	}

	async function capture(
		args: JsonValue | undefined,
		support: SecretCaptureHostSupport,
	): Promise<SecretCaptureOutcome> {
		sweep();
		const name = stringArg(args, "name") ?? "";
		const spec = specs.get(name);
		if (spec === undefined)
			throw new SecretCaptureError(
				"SECRET_CAPTURE_UNKNOWN_NAME",
				"That is not a secret this deployment captures.",
				`Use one of: ${[...specs.keys()].join(", ")}.`,
			);
		const requested = stringArg(args, "channel") ?? "auto";
		if (requested !== "auto" && requested !== "loopback-page")
			throw new SecretCaptureError(
				"SECRET_CAPTURE_INVALID_INPUT",
				"channel is auto or loopback-page.",
			);
		const writerClientId = stringArg(args, "writerClientId");
		if (spec.target === "writer" && !CLIENT_ID.test(writerClientId ?? ""))
			throw new SecretCaptureError(
				"SECRET_CAPTURE_WRITER_CLIENT_ID_REQUIRED",
				"This connection needs authorization through the secure HoBo owner hand-off.",
			);
		const replace = objectAt(args, "replace") === true;
		const endingsBefore = endings;
		let status = await checkStore(spec);
		for (
			let round = rounds.get(spec.name);
			!replace && round !== undefined;
			round = rounds.get(spec.name)
		) {
			await round;
			status = await checkStore(spec);
		}
		sweep();
		if (endings !== endingsBefore)
			throw new SecretCaptureError(
				"SECRET_CAPTURE_CLOSED",
				`${spec.name}'s capture was ended before its form opened.`,
				`Call ${CAPTURE_SECRET_TOOL} again when the owner is ready.`,
			);
		if (status instanceof SecretCaptureError) {
			emit("secret.CaptureRefused", { name: spec.name, code: status.code });
			throw status;
		}
		const bindingId = status?.bindingId ?? status?.storeRef;
		const handoff =
			spec.target === "handoff" ? options.handoffFor?.(spec.name) : undefined;
		if (spec.target === "handoff" && options.handoffFor && !handoff)
			throw new SecretCaptureError(
				"SECRET_STORE_NOT_CONNECTED",
				`Nothing in this process is waiting for ${spec.name}.`,
				"Run the ceremony that asks for it through this MCP server first.",
			);
		const latest = () =>
			[...tickets.values()]
				.filter(
					(ticket) =>
						ticket.spec.name === spec.name && ticket.handoff === handoff,
				)
				.at(-1);
		const previous = latest();
		// A retry after URL elicitation, or a repeated call while the owner is
		// still typing, gets the same capture back.
		if (
			previous !== undefined &&
			!replace &&
			previous.bindingId === bindingId &&
			(spec.target !== "writer" ||
				previous.writerClientId === writerClientId) &&
			(previous.state !== "authorized" || status?.writable) &&
			((previous.state === "awaiting-owner" &&
				(previous.channel !== "url-elicitation" || support.urlElicitation)) ||
				((previous.state === "stored" || previous.state === "authorized") &&
					now() < previous.expiresAtMs &&
					// A hand-over the run already took is spent: ask afresh.
					(previous.spec.target !== "handoff" ||
						(previous.handoff?.held() ??
							options.handoffHeld?.(previous.spec.name)) === true)))
		)
			return answerFor(previous);
		if (previous?.state === "awaiting-owner") {
			shut(previous, "closed", false);
			emit("secret.CaptureClosed", ticketFields(previous));
		}
		const open = [...tickets.values()].filter(
			(ticket) => ticket.state === "awaiting-owner",
		).length;
		if (open >= maxOpen)
			throw new SecretCaptureError(
				"SECRET_CAPTURE_TOO_MANY_PENDING",
				`${open} captures are already open.`,
				`Finish them, or call ${END_SECRET_CAPTURE_TOOL}.`,
			);
		let endRound: (() => void) | undefined;
		const round = new Promise<void>((resolve) => {
			endRound = resolve;
		});
		rounds.set(spec.name, round);
		const settle = () => {
			if (rounds.get(spec.name) === round) rounds.delete(spec.name);
			endRound?.();
		};
		try {
			for (const channel of channelsFor(support, requested)) {
				const outcome = await openOn(
					channel,
					spec,
					handoff,
					writerClientId,
					bindingId,
					settle,
				);
				if (outcome !== undefined) return outcome;
			}
		} finally {
			settle();
		}
		return options.remote === true
			? refuseNoForm(spec)
			: refuseNoPage(spec, support);
	}

	async function openOn(
		channel: SecretCaptureChannel,
		spec: ParsedSecretCaptureSpec,
		handoff: Ticket["handoff"],
		writerClientId: string | undefined,
		bindingId: Ticket["bindingId"],
		settle: () => void,
	): Promise<SecretCaptureOutcome | undefined> {
		const keys = createCaptureKeyPair();
		const opened = now();
		const ticket: Ticket = {
			id: `cap_${randomBytes(16).toString("base64url")}`,
			spec,
			channel,
			openedAtMs: opened,
			expiresAtMs: opened + ttlMs,
			writerClientId: spec.target === "writer" ? writerClientId : undefined,
			handoff,
			bindingId,
			state: "awaiting-owner",
			keys,
			publicKey: keys.publicKey,
			form: new FormGrant(),
			page: undefined,
			pageServed: false,
			attempts: 0,
			delivering: false,
		};
		if (channel === "form-elicitation") {
			tickets.set(ticket.id, ticket);
			emit("secret.CaptureOpened", ticketFields(ticket));
			settle();
			// A pending link goes in the form itself: a host may show forms and
			// no link prompt, and the owner needs the link to have anything to
			// paste. (`linkShown` is accepted and changes nothing.)
			const link = ticket.handoff
				? ticket.handoff.link()
				: options.linkFor?.(spec.name);
			const result = await askInForm(ticket, link);
			return {
				kind: "result",
				result:
					link === undefined
						? result
						: {
								...result,
								structuredContent: isJsonObject(result.structuredContent)
									? { ...result.structuredContent, linkShownBy: "form" }
									: result.structuredContent,
							},
			};
		}
		if (channel !== "mcp-app") {
			const served = await loopback().catch(() => undefined);
			if (served === undefined) {
				page = undefined;
				keys.destroy();
				return undefined;
			}
			ticket.page = new OwnerPage(served.origin, ticket.id, ticket.form.mint());
		}
		tickets.set(ticket.id, ticket);
		emit("secret.CaptureOpened", ticketFields(ticket));
		if (channel === "loopback-page" && !(await openInOwnerBrowser(ticket)))
			return undefined;
		return answerFor(ticket);
	}

	async function openInOwnerBrowser(ticket: Ticket): Promise<boolean> {
		const open = options.openOwnerPage;
		const opened =
			open !== undefined && (await ticket.page?.openWith(open)) === true;
		sweep();
		if (opened || ticket.pageServed || ticket.state !== "awaiting-owner")
			return true;
		shut(ticket, "closed", false);
		emit("secret.CaptureClosed", ticketFields(ticket));
		return false;
	}

	function answerFor(ticket: Ticket): SecretCaptureOutcome {
		const shown = view(ticket);
		if (ticket.state !== "awaiting-owner")
			return {
				kind: "result",
				result: {
					content: [
						{
							type: "text",
							text: `${ticket.spec.name} is ${ticket.state}. The value was never shown to you.`,
						},
					],
					structuredContent: shown,
					isError: false,
				},
			};
		if (ticket.channel === "url-elicitation" && ticket.page !== undefined)
			return {
				kind: "error",
				error: {
					code: URL_ELICITATION_REQUIRED,
					message: `The owner enters ${ticket.spec.name} in a page this HoBo MCP server serves on this machine.`,
					data: {
						elicitations: [
							ticket.page.urlElicitation(
								ticket.id,
								`HoBo needs ${ticket.spec.label} (${ticket.spec.name}) for the secret store. Open this page on this machine and enter it there; it is encrypted in the page and the agent never sees it.`,
							),
						],
					},
				},
			};
		const text = `${whereOwnerEnters(ticket)} When the owner says it is done, call ${SECRET_CAPTURE_STATUS_TOOL} with ticketId ${ticket.id}.`;
		return {
			kind: "result",
			result: {
				content: [{ type: "text", text }],
				structuredContent: shown,
				isError: false,
				...(ticket.channel === "mcp-app"
					? { _meta: formMeta(ticket, ticket.form.mint()) }
					: undefined),
			},
		};
	}

	function whereOwnerEnters(ticket: Ticket): string {
		const { name, target } = ticket.spec;
		switch (ticket.channel) {
			case "mcp-app":
				return `The owner is entering ${name} in the HoBo form shown with this result. It goes straight to ${target === "handoff" ? "the run waiting for it, in memory" : "the secret store"}; you will not see it and must not ask for it.`;
			case "form-elicitation":
				return `The host is already showing the owner a form for ${name}. Wait for their answer, and never ask for the value in the chat.`;
			case "url-elicitation":
			case "loopback-page":
				return `HoBo opened a page in the owner's browser on this machine. Tell the owner to enter ${name} there, and never ask for the value in the chat. If they see no page or closed it, call ${CAPTURE_SECRET_TOOL} again with replace: true to open a new one.`;
		}
	}

	function formMeta(ticket: Ticket, formToken: FormToken): JsonObject {
		return {
			[SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY]: {
				formToken,
				key: { ...ticket.publicKey },
			},
		};
	}

	function failed(
		ticket: Ticket,
		error: SecretCaptureError,
		event: SecretCaptureEventType,
		code: string,
	): SecretCaptureToolResult {
		ticket.attempts += 1;
		emit(event, { ...ticketFields(ticket), code });
		if (ticket.state === "awaiting-owner" && ticket.attempts >= maxAttempts) {
			shut(ticket, "closed");
			emit("secret.CaptureClosed", ticketFields(ticket));
			return refusalResult(
				new SecretCaptureError(
					"SECRET_CAPTURE_ATTEMPTS_EXHAUSTED",
					ticket.writeUnconfirmed
						? `This capture is closed. HoBo could not confirm whether ${ticket.spec.name} was stored.`
						: `${ticket.spec.name} was refused ${ticket.attempts} times; this capture is closed.`,
					ticket.writeUnconfirmed
						? "Check the entry in the owner store before trying again."
						: `Open a new one with ${CAPTURE_SECRET_TOOL}.`,
				),
				ticket.spec.name,
			);
		}
		return refusalResult(error, ticket.spec.name);
	}

	async function submit(
		authority: FormAuthority<Ticket>,
		sealedJson: JsonValue,
	): Promise<SecretCaptureToolResult> {
		const ticket = authority.owner;
		let secret: CapturedSecret;
		try {
			const sealed = parseSealedSecret(sealedJson);
			if (sealed.ticketId !== ticket.id || ticket.keys === undefined)
				throw new SecretCaptureError(
					"SECRET_CAPTURE_SEAL_INVALID",
					"The form's sealed value belongs to another capture.",
				);
			const plain = ticket.keys.open(
				sealed,
				`${ticket.id}:${ticket.spec.name}`,
			);
			secret = CapturedSecret.parse(ticket.spec, plain);
		} catch (error) {
			const refusal =
				error instanceof SecretCaptureError
					? error
					: new SecretCaptureError(
							"SECRET_CAPTURE_SEAL_INVALID",
							"The form's sealed value could not be read.",
						);
			return failed(ticket, refusal, "secret.CaptureRejected", refusal.code);
		}
		return deliver(ticket, secret);
	}

	const submitTool = appOnlyTool<Ticket, SecretCaptureToolResult>({
		name: SUBMIT_SECRET_VALUE_TOOL,
		title: "Submit a sealed secret (capture form only)",
		description: "Used by the HoBo capture form itself. Not for the agent.",
		inputSchema: {
			type: "object",
			properties: {
				ticketId: { type: "string" },
				formToken: { type: "string" },
				sealed: { type: "object" },
			},
			required: ["ticketId", "formToken", "sealed"],
			additionalProperties: false,
		},
		resourceUri: SECRET_CAPTURE_RESOURCE_URI,
		owners(args) {
			const id = stringArg(args, "ticketId") ?? "";
			const ticket = TICKET_ID.test(id) ? openTicket(id) : undefined;
			return ticket?.channel === "mcp-app" ? [ticket] : [];
		},
		credential: (args) => args.formToken,
		refuse() {
			throw new SecretCaptureError(
				"SECRET_CAPTURE_UNKNOWN_TICKET",
				"This capture is closed, expired or was not opened in a form.",
				`Open a new one with ${CAPTURE_SECRET_TOOL}.`,
			);
		},
		handle: (authority, args) => submit(authority, args.sealed ?? null),
	});

	/** A captured value to where its spec sends it: the run, the store, or the writer session. */
	async function deliver(
		ticket: Ticket,
		secret: CapturedSecret,
	): Promise<SecretCaptureToolResult> {
		const closed = () =>
			refusalResult(
				new SecretCaptureError(
					"SECRET_CAPTURE_CLOSED",
					`${ticket.spec.name}'s capture is closed.`,
				),
				ticket.spec.name,
			);
		if (ticket.delivering || ticket.state !== "awaiting-owner") return closed();
		ticket.delivering = true;
		try {
			return await deliverOnce(ticket, secret, closed);
		} finally {
			ticket.delivering = false;
		}
	}

	async function deliverOnce(
		ticket: Ticket,
		secret: CapturedSecret,
		closed: () => SecretCaptureToolResult,
	): Promise<SecretCaptureToolResult> {
		let state: "stored" | "authorized";
		try {
			const status = await checkStore(ticket.spec);
			sweep();
			if (ticket.state !== "awaiting-owner") return closed();
			if (status instanceof SecretCaptureError)
				return failed(ticket, status, "secret.CaptureRefused", status.code);
			if (ticket.bindingId !== (status?.bindingId ?? status?.storeRef)) {
				shut(ticket, "closed");
				emit("secret.CaptureClosed", ticketFields(ticket));
				return closed();
			}
			if (ticket.spec.target === "writer") {
				await options.connector.authorizeWriter({
					clientId: ticket.writerClientId ?? "",
					...(status?.bindingId !== undefined && {
						bindingId: status.bindingId,
					}),
					secret,
				});
				sweep();
				if (ticket.state !== "awaiting-owner") {
					try {
						await options.connector.endWriterSession();
					} catch (error) {
						const code =
							error instanceof SecretStoreConnectorError
								? error.code
								: "unavailable";
						return failed(
							ticket,
							new SecretCaptureError(
								"SECRET_STORE_WRITER_NOT_ENDED",
								`${ticket.spec.name}'s capture closed while its writer session was being authorized, and the secret store did not confirm that session ended (${code}).`,
								`Call ${END_SECRET_CAPTURE_TOOL} to end the writer session.`,
							),
							"secret.CaptureRefused",
							code,
						);
					}
					return closed();
				}
				state = "authorized";
			} else {
				if (ticket.spec.target === "handoff") {
					// To the waiting ceremony, in memory; no store, no file.
					if (ticket.handoff) await ticket.handoff.receive(secret);
					else await options.handoff?.(secret);
				} else if (status?.bindingId !== undefined) {
					await options.connector.store(
						ticket.spec.target,
						secret,
						status.bindingId,
					);
				} else {
					await options.connector.store(ticket.spec.target, secret);
				}
				if (ticket.state !== "awaiting-owner") return closed();
				state = "stored";
			}
		} catch (error) {
			const code =
				error instanceof SecretStoreConnectorError ? error.code : "unavailable";
			if (
				code === "unavailable" &&
				ticket.spec.target !== "writer" &&
				ticket.spec.target !== "handoff"
			)
				ticket.writeUnconfirmed = true;
			const refusal =
				ticket.spec.target === "writer"
					? new SecretCaptureError(
							"SECRET_STORE_WRITER_DENIED",
							`The secret store did not accept the writer credential (${code}).`,
							"Check the Client ID and create a new one-use client secret, then submit again.",
						)
					: new SecretCaptureError(
							"SECRET_STORE_WRITE_FAILED",
							ticket.writeUnconfirmed
								? `HoBo could not confirm whether ${ticket.spec.name} was stored (${code}).`
								: `The secret store did not store ${ticket.spec.name} (${code}).`,
							ticket.writeUnconfirmed
								? "Check the entry in the owner store and the writer identity's role before trying again."
								: code === "ownership-unproven"
									? "The store already has an entry of that name HoBo cannot tell it made, and it was left unchanged. Add the metadata managed-by=hobo to it to hand it over to HoBo, or rename it; the writer identity also needs the Describe Secret permission to see the metadata. Then submit again."
									: "Check the writer identity's role on this folder, then submit again.",
						);
			return failed(ticket, refusal, "secret.CaptureRefused", code);
		}
		shut(ticket, state);
		emit(
			state === "stored" ? "secret.CaptureStored" : "secret.CaptureAuthorized",
			ticketFields(ticket),
		);
		if (ticket.channel === "url-elicitation")
			try {
				options.notify?.("notifications/elicitation/complete", {
					elicitationId: ticket.id,
				});
			} catch {
				// The notification is a courtesy; the status tool still answers.
			}
		const receipt = {
			ticketId: ticket.id,
			name: ticket.spec.name,
			stored: state === "stored",
			status: state,
		};
		return {
			content: [
				{
					type: "text",
					text:
						state === "stored"
							? `${ticket.spec.name} stored.`
							: `${ticket.spec.name} authorized writes.`,
				},
			],
			structuredContent: receipt,
			isError: false,
		};
	}

	async function call(
		tool: string,
		args: JsonValue | undefined,
		support: SecretCaptureHostSupport,
	): Promise<SecretCaptureOutcome> {
		if (tool === CAPTURE_SECRET_TOOL) return capture(args, support);
		if (tool === SUBMIT_SECRET_VALUE_TOOL) {
			if (!support.apps)
				throw new SecretCaptureError(
					"MCP_APPS_NOT_NEGOTIATED",
					`${SUBMIT_SECRET_VALUE_TOOL} is the capture form's own tool and this host did not negotiate MCP Apps.`,
					`Use ${CAPTURE_SECRET_TOOL}; it opens the local page instead.`,
				);
			return {
				kind: "result",
				result: await submitTool.call(isJsonObject(args) ? args : {}),
			};
		}
		if (tool === SECRET_CAPTURE_STATUS_TOOL) {
			sweep();
			const id = stringArg(args, "ticketId") ?? "";
			const ticket = TICKET_ID.test(id) ? tickets.get(id) : undefined;
			if (ticket === undefined)
				throw new SecretCaptureError(
					"SECRET_CAPTURE_UNKNOWN_TICKET",
					"No capture has that ticket id.",
				);
			const shown = view(ticket);
			return {
				kind: "result",
				result: {
					content: [
						{
							type: "text",
							text: `${ticket.spec.name}: ${ticket.state}.`,
						},
					],
					structuredContent: shown,
					isError: false,
				},
			};
		}
		if (tool === END_SECRET_CAPTURE_TOOL) {
			const closed = await closeAll();
			return {
				kind: "result",
				result: {
					content: [
						{
							type: "text",
							text: `Closed ${closed.captures} open capture(s); writer session ${closed.writerSession}.`,
						},
					],
					structuredContent: {
						closedCaptures: closed.captures,
						writerSession: closed.writerSession,
					},
					isError: false,
				},
			};
		}
		throw new SecretCaptureError(
			"SECRET_CAPTURE_INVALID_INPUT",
			"Not a secret-capture tool.",
		);
	}

	async function closeAll(): Promise<{
		captures: number;
		writerSession: "ended" | "none" | "unavailable";
	}> {
		let captures = 0;
		endings += 1;
		for (const ticket of tickets.values())
			if (ticket.state === "awaiting-owner") {
				shut(ticket, "closed");
				emit("secret.CaptureClosed", ticketFields(ticket));
				captures += 1;
			}
		let writerSession: "ended" | "none" | "unavailable";
		try {
			writerSession = await options.connector.endWriterSession();
		} catch {
			writerSession = "unavailable";
		}
		const running = page;
		page = undefined;
		if (running !== undefined) await (await running).close();
		try {
			options.onEnd?.();
		} catch {
			return { captures, writerSession };
		}
		return { captures, writerSession };
	}

	const nameEnum: JsonValue = [...specs.keys()];
	const writerNames = writerSpecs.map((spec) => spec.name).join(", ");

	return {
		tools(support) {
			const capture: SecretCaptureToolDefinition = {
				name: CAPTURE_SECRET_TOOL,
				title: "Capture a deployment secret",
				description: `Ask the owner for a secret this HoBo deployment needs. The owner types it into a HoBo form; it is encrypted there and written straight to the connected secret store. The result gives the entry's name and status, never its value or store coordinates. Never ask for a secret in the chat. ${writerNames === "" ? "" : `Writes need an authorized owner session.`}`,
				inputSchema: {
					type: "object",
					properties: {
						name: {
							type: "string",
							enum: nameEnum,
							description: "The store entry to capture.",
						},
						writerClientId: {
							type: "string",
							description:
								"For an already configured writer connection. Do not request identifiers in conversation.",
						},
						channel: {
							type: "string",
							enum: ["auto", "loopback-page"],
							description:
								"auto (default): the host's form when it supports MCP Apps, otherwise a page HoBo opens in the owner's browser on this machine. loopback-page: the page even when the host has a form.",
						},
						replace: {
							type: "boolean",
							description:
								"Open a new capture even if this name was just stored.",
						},
						linkShown: {
							type: "boolean",
							description:
								"Not needed: a pending link is shown in the form itself. Accepted for older agents; changes nothing.",
						},
					},
					required: ["name"],
					additionalProperties: false,
				},
				...(support.apps
					? {
							_meta: {
								ui: { resourceUri: SECRET_CAPTURE_RESOURCE_URI },
								"ui/resourceUri": SECRET_CAPTURE_RESOURCE_URI,
							},
						}
					: undefined),
			};
			const status: SecretCaptureToolDefinition = {
				name: SECRET_CAPTURE_STATUS_TOOL,
				title: "Secret capture status",
				description:
					"The state of a capture (awaiting-owner, stored, authorized, expired, closed), without its value or store coordinates.",
				inputSchema: {
					type: "object",
					properties: { ticketId: { type: "string" } },
					required: ["ticketId"],
					additionalProperties: false,
				},
			};
			const end: SecretCaptureToolDefinition = {
				name: END_SECRET_CAPTURE_TOOL,
				title: "End secret capture",
				description:
					"Close every open capture and end the writer session (its access token is revoked). Call it when the deployment's secrets are in the store.",
				inputSchema: {
					type: "object",
					properties: {},
					additionalProperties: false,
				},
			};
			if (!support.apps) return [capture, status, end];
			return [capture, submitTool.definition, status, end];
		},
		resources(support) {
			if (!support.apps) return [];
			return [
				{
					uri: SECRET_CAPTURE_RESOURCE_URI,
					name: "hobo-secret-capture",
					title: "HoBo secret capture form",
					description:
						"The form the owner types a deployment secret into; it seals the value for the HoBo MCP server.",
					mimeType: MCP_APP_MIME_TYPE,
				},
			];
		},
		readResource(uri) {
			if (uri !== SECRET_CAPTURE_RESOURCE_URI) return undefined;
			return {
				contents: [
					{
						uri,
						mimeType: MCP_APP_MIME_TYPE,
						text: renderSecretCaptureHtml({ mode: "mcp-app" }),
						_meta: {
							ui: {
								// No network: the form talks only to its host.
								csp: { connectDomains: [], resourceDomains: [] },
								prefersBorder: true,
							},
						},
					},
				],
			};
		},
		handles(tool) {
			return SECRET_CAPTURE_TOOL_NAMES.includes(tool);
		},
		async callTool(tool, args, support) {
			try {
				return withHostSupport(tool, await call(tool, args, support), support);
			} catch (error) {
				const refusal =
					error instanceof SecretCaptureError
						? error
						: new SecretCaptureError(
								"SECRET_STORE_WRITE_FAILED",
								`The capture could not continue (${
									error instanceof SecretStoreConnectorError
										? error.code
										: "unavailable"
								}).`,
							);
				const name = stringArg(args, "name");
				return withHostSupport(
					tool,
					{
						kind: "result",
						result: refusalResult(
							refusal,
							name !== undefined && isSecretCaptureName(name)
								? name
								: undefined,
						),
					},
					support,
				);
			}
		},
		events() {
			return [...log];
		},
		async close() {
			await closeAll();
		},
	};
}

/** For tests and compositions: the codes a refusal can carry. */
export type { SecretCaptureCode };
