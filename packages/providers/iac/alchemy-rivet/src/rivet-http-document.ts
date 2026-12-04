/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
import { types } from "node:util";
import {
	type BindleDocumentClaim,
	type BindleDocumentGraph,
	createAtomicDocumentEngine,
	createBindleDocumentRecordScope,
} from "@hobo/data-core";
import { AlchemyIacError } from "@hobo/iac-alchemy";
import { isRivetAsyncResult } from "@hobo/iac-alchemy/rivet/composition";
import {
	createRivetHttpActor,
	isRivetHttpBinding,
	type RivetHttpBinding,
	type RivetHttpRequestObservation,
} from "@hobo/iac-alchemy/rivet/runtime";
import {
	createRivetDocumentClient,
	isRivetDocumentBinding,
	type RivetDocumentBinding,
	type RivetDocumentClientOptions,
} from "@hobo/runtime-rivet";

type RecordScope = ReturnType<typeof createBindleDocumentRecordScope>;
export type RivetDocumentHttpEntrypoint = () => (
	request: Request,
) => Response | Promise<Response>;
export interface RivetHttpDocumentApplication {
	readonly http: RivetHttpBinding<RivetDocumentHttpEntrypoint>;
	readonly document: RivetDocumentBinding;
	readonly bindleName: string;
	readonly grant: RecordScope["grant"];
	readonly records: RecordScope["records"];
}
export interface RivetHttpDocumentOptions {
	readonly actorName: string;
	readonly document: RivetDocumentBinding;
	readonly graph: BindleDocumentGraph;
	readonly client: RivetDocumentClientOptions;
	readonly verifyScope: (
		claim: Readonly<{
			httpActorName: string;
			document: RivetDocumentBinding;
			client: RivetDocumentClientOptions;
		}>,
	) => boolean;
	readonly authorizeRecord: (claim: BindleDocumentClaim) => boolean;
	readonly authorizeHttp: (
		claim: RivetHttpRequestObservation,
	) => boolean | Promise<boolean>;
	readonly application: (
		records: RecordScope["records"],
	) => (request: Request) => Response | Promise<Response>;
}
const applications = new WeakMap<
	RivetHttpDocumentApplication,
	{
		readonly http: RivetHttpDocumentApplication["http"];
		readonly document: RivetDocumentBinding;
		readonly bindleName: string;
		readonly grant: RecordScope["grant"];
		readonly records: RecordScope["records"];
		readonly verify: () => boolean;
	}
>();
export function isRivetHttpDocumentApplication(
	value: unknown,
): value is RivetHttpDocumentApplication {
	try {
		if (typeof value !== "object" || value === null || types.isProxy(value))
			return false;
		const app = value as RivetHttpDocumentApplication;
		const captured = applications.get(app);
		return (
			captured !== undefined &&
			app.http === captured.http &&
			app.document === captured.document &&
			app.bindleName === captured.bindleName &&
			app.grant === captured.grant &&
			app.records === captured.records &&
			isRivetHttpBinding(captured.http) &&
			isRivetDocumentBinding(captured.document) &&
			captured.verify()
		);
	} catch {
		return false;
	}
}
function boundedAuthority<Claim>(
	check: (claim: Claim) => boolean,
	capacity: number,
): (claim: Claim) => boolean {
	let occupied = 0;
	return (claim) => {
		if (occupied >= capacity) return false;
		occupied++;
		try {
			const decision: unknown = check(claim);
			if (
				(typeof decision === "object" && decision !== null) ||
				typeof decision === "function"
			) {
				isRivetAsyncResult(decision);
				return false;
			}
			occupied--;
			return decision === true;
		} catch {
			occupied--;
			return false;
		}
	};
}
export function createRivetHttpDocumentApplication(
	options: RivetHttpDocumentOptions,
): RivetHttpDocumentApplication {
	const names = [
		"actorName",
		"document",
		"graph",
		"client",
		"verifyScope",
		"authorizeRecord",
		"authorizeHttp",
		"application",
	];
	if (
		typeof options !== "object" ||
		options === null ||
		types.isProxy(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null) ||
		Reflect.ownKeys(options).length !== names.length
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"application options must be own data",
		);
	for (const name of names) {
		const field = Object.getOwnPropertyDescriptor(options, name);
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"RIVET_SOURCE_INVALID",
				"application options must be own data",
			);
	}
	const {
		actorName,
		document,
		graph,
		client: suppliedClient,
		verifyScope,
		authorizeRecord,
		authorizeHttp,
		application,
	} = options;
	if (
		typeof actorName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		!isRivetDocumentBinding(document) ||
		document.actorName === actorName ||
		[verifyScope, authorizeRecord, authorizeHttp, application].some(
			(fn) => typeof fn !== "function" || types.isProxy(fn),
		)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"a document, application and host authorities are required",
		);
	const clientNames = [
		"actorName",
		"actorId",
		"actorKey",
		"semanticDigest",
		"transport",
		"maxInFlight",
		"timeoutMs",
		"verify",
	];
	if (
		typeof suppliedClient !== "object" ||
		suppliedClient === null ||
		types.isProxy(suppliedClient) ||
		(Object.getPrototypeOf(suppliedClient) !== Object.prototype &&
			Object.getPrototypeOf(suppliedClient) !== null) ||
		Reflect.ownKeys(suppliedClient).length !== clientNames.length
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"client options must be own data",
		);
	for (const name of clientNames) {
		const field = Object.getOwnPropertyDescriptor(suppliedClient, name);
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"RIVET_SOURCE_INVALID",
				"client options must be own data",
			);
	}
	const key = suppliedClient.actorKey;
	if (
		!Array.isArray(key) ||
		types.isProxy(key) ||
		Object.getPrototypeOf(key) !== Array.prototype ||
		key.length < 1 ||
		key.length > 16 ||
		Reflect.ownKeys(key).length !== key.length + 1
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"client actor key must be own data",
		);
	const parts: string[] = [];
	for (let i = 0; i < key.length; i++) {
		const field = Object.getOwnPropertyDescriptor(key, String(i));
		if (
			field?.enumerable !== true ||
			!Object.hasOwn(field, "value") ||
			typeof field.value !== "string"
		)
			throw new AlchemyIacError(
				"RIVET_SOURCE_INVALID",
				"client actor key must be own data",
			);
		parts.push(field.value);
	}
	const client = Object.freeze({
		...suppliedClient,
		actorKey: Object.freeze(parts),
	});
	if (
		client.actorName !== document.actorName ||
		client.semanticDigest !== document.semanticDigest
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the document client does not match the actor",
		);
	if (
		!Number.isSafeInteger(client.maxInFlight) ||
		client.maxInFlight < 1 ||
		client.maxInFlight > 32
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"client authority capacity is invalid",
		);
	const verifyScopeBounded = boundedAuthority(verifyScope, client.maxInFlight);
	const authorizeRecordBounded = boundedAuthority(
		authorizeRecord,
		client.maxInFlight,
	);
	const scopeClaim = Object.freeze({
		httpActorName: actorName,
		document,
		client,
	});
	const verify = () => {
		try {
			return (
				isRivetDocumentBinding(document) &&
				verifyScopeBounded(scopeClaim) &&
				isRivetDocumentBinding(document)
			);
		} catch {
			return false;
		}
	};
	if (!verify())
		throw new AlchemyIacError(
			"RIVET_SOURCE_UNVERIFIED",
			"the host did not verify the document transport scope",
		);
	const executor = createRivetDocumentClient({
		...client,
		verify: (claim) => {
			if (!verify()) return false;
			const decision = client.verify(claim);
			return typeof decision === "boolean" ? decision && verify() : decision;
		},
	});
	const scope = createBindleDocumentRecordScope(
		graph,
		document.actorName,
		createAtomicDocumentEngine(executor).records,
		(claim) => verify() && authorizeRecordBounded(claim) && verify(),
	);
	if (graph.applicationName !== actorName)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the graph does not match the application actor",
		);
	const bindleName = graph.bindleName;
	const entrypoint: RivetDocumentHttpEntrypoint = () => {
		if (!verify())
			throw new AlchemyIacError(
				"RIVET_SOURCE_UNVERIFIED",
				"document transport scope is unavailable",
			);
		const handler = application(scope.records);
		if (
			isRivetAsyncResult(handler) ||
			typeof handler !== "function" ||
			types.isProxy(handler)
		)
			throw new TypeError("rivet_document.invalid_application");
		return handler;
	};
	const http = createRivetHttpActor({
		actorName,
		entrypoint,
		verifyEntrypoint: verify,
		authorizationCoverage: "admission-and-response",
		authorize: authorizeHttp,
	});
	const result = Object.freeze({
		http,
		document,
		bindleName,
		grant: scope.grant,
		records: scope.records,
	});
	applications.set(result, { ...result, verify });
	return result;
}
