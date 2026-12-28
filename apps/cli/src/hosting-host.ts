import { mkdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import {
	CI_PLAN_MAX_BYTES,
	CI_PLAN_PATH,
	createCiPlanEndpoint,
} from "@hobo/ci-core/plan-endpoint";
import type { SharedHostingBudgetAuthority } from "@hobo/control-plane";
import { parseBudgetPolicyDocumentJson, parseTenantId } from "@hobo/core";
import { billingPeriod } from "@hobo/data-postgres";
import {
	openPostgresTenantBilling,
	type TenantBilling,
} from "@hobo/economics-billing";
import { checkHostingHost } from "./_generated/cue/hobo/parse.js";
import type { HostingHost } from "./_generated/cue/hobo/types.js";
import { createCdOwnerSessions } from "./cd-release-session.js";
import { hostedCiPlan } from "./hosted-billing.js";
import { createStorageMeter, postgresDatabaseBytes } from "./hosted-storage.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import {
	createProductionYardRuntime,
	type ProductionYardRuntime,
	type ProductionYardRuntimeOptions,
} from "./platform/compose.js";
import { createResolverHostingTransitionProvider } from "./resolver-hosting-provider.js";
import { certificateServes } from "./tls-identity.js";

const SETTINGS_ENTRY = "HOBO_HOSTING_HOST";
const DATABASE_ENTRY = "HOBO_BILLING_DATABASE_URL";
const TOKEN_ENTRY = "HOBO_HOSTING_PLAN_TOKEN";
const TLS_KEY_ENTRY = "HOBO_HOSTING_TLS_KEY";
const TLS_CERT_ENTRY = "HOBO_HOSTING_TLS_CERT";
const NO_DEPLOYMENTS =
	"this host has no approved deployment templates or provider quotes";
const LEDGER_LIMITS = {
	connectionTimeoutMs: 2_000,
	lockTimeoutMs: 2_000,
	statementTimeoutMs: 4_000,
	transactionTimeoutMs: 4_500,
};
const READY_FOR_MS = 5_000;
const SAMPLE_EVERY_MS = 300_000;
const DRAIN_MS = 30_000;

type ConfigureHosting = ProductionYardRuntimeOptions["configureHosting"];
type HostingConfiguration = Awaited<ReturnType<ConfigureHosting>>;

export interface HostingHostInput {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly hoboHome: string;
	readonly host: string;
	readonly port: number;
	readonly log: (line: string) => void;
	readonly nowMs?: () => number;
	readonly readSecret?: (entry: string) => Promise<string | undefined>;
	readonly configureHosting?: (
		input: Parameters<ConfigureHosting>[0] & { readonly tenant: string },
	) => Promise<Omit<HostingConfiguration, "billing">>;
}

export interface HostingServer {
	readonly url: string;
	readonly port: number;
	readonly runtime: ProductionYardRuntime;
	close(): Promise<void>;
}

export class HostingHostRefusal extends Error {
	readonly code = "hosting-host-refused";
	constructor(
		message: string,
		readonly remediation: string,
	) {
		super(message);
		this.name = "HostingHostRefusal";
	}
}

const refusedDeployments: SharedHostingBudgetAuthority = {
	persistence: "durable-cas",
	resolve: () => Promise.reject(new Error(NO_DEPLOYMENTS)),
	reserve: async () => ({ ok: false, reason: NO_DEPLOYMENTS }),
	lookup: async () => ({ status: "missing", reservedMicros: 0 }),
	claimExecution: async () => ({ ok: false, reason: NO_DEPLOYMENTS }),
	uncertain: () => Promise.reject(new Error(NO_DEPLOYMENTS)),
	settle: async () => ({ ok: false, reason: NO_DEPLOYMENTS }),
};

function withoutDeployments(
	nowMs: () => number,
): NonNullable<HostingHostInput["configureHosting"]> {
	return async ({ store, defaultRegistry, tenant }) => {
		const context = {
			tenantId: tenant,
			actor: { kind: "service", id: "hobo-hosting" } as const,
			fenceToken: 1n,
		};
		return {
			registry: defaultRegistry,
			authority: refusedDeployments,
			budgetId: "hosting",
			execution: {
				context,
				templates: new Map(),
				authorize: async () => ({ allowed: false }),
				provider: createResolverHostingTransitionProvider({
					store,
					context,
					mutationJournal: createDurableHostingMutationJournal({
						store,
						...context,
						nowMs,
					}),
					artifacts: new Map(),
					resourceArtifacts: new Map(),
					providers: new Map(),
					routing: new Map(),
					health: new Map(),
					billing: { observe: async () => [] },
					nowMs,
				}),
			},
		};
	};
}

function parseSettings(document: string): HostingHost {
	const invalid = (reason: string) =>
		new HostingHostRefusal(
			`owner://${SETTINGS_ENTRY} ${reason}`,
			`Write ${SETTINGS_ENTRY} as the hosted host record in apps/cli/README.md.`,
		);
	let checked: ReturnType<typeof checkHostingHost>;
	try {
		checked = checkHostingHost(parseBudgetPolicyDocumentJson(document));
	} catch {
		throw invalid("is not a JSON document");
	}
	if (!checked.ok) throw invalid("is not a hosted host record");
	const settings = checked.value;
	if (URL.parse(settings.origin)?.origin !== settings.origin)
		throw invalid("needs an exact HTTPS origin");
	const databases = settings.storage.map(({ tenantId, resource }) =>
		JSON.stringify([tenantId, resource]),
	);
	if (new Set(databases).size !== databases.length)
		throw invalid("names one tenant's storage resource twice");
	return settings;
}

async function readStore(
	input: Pick<HostingHostInput, "cwd" | "env" | "log" | "readSecret">,
	nowMs: number,
) {
	const sessions = input.readSecret ? undefined : createCdOwnerSessions(input);
	const ownerSecret = async (entry: string) =>
		(
			await sessions
				?.credentials(input.cwd, "cd")
				.resolve(`owner://${entry}`, "hosted-host")
		)?.token;
	const read = async (entry: string): Promise<string> => {
		const value = await (input.readSecret ?? ownerSecret)(entry).catch(
			() => undefined,
		);
		if (!value)
			throw new HostingHostRefusal(
				`owner://${entry} could not be read`,
				`Add ${entry} to the CD owner store, then start the host again.`,
			);
		return value;
	};
	try {
		if (
			sessions &&
			(await sessions.establish(input.cwd, "cd")).status !== "established"
		)
			throw new HostingHostRefusal(
				"the owner store session is not established",
				"Sign in to the CD owner store, then start the host again.",
			);
		const settings = parseSettings(await read(SETTINGS_ENTRY));
		const [connectionString, token, key, cert, ...databases] =
			await Promise.all([
				read(DATABASE_ENTRY),
				read(TOKEN_ENTRY),
				read(TLS_KEY_ENTRY),
				read(TLS_CERT_ENTRY),
				...settings.storage.map(async (database) => ({
					...database,
					url: await read(database.databaseUrlEntry),
				})),
			]);
		if (!certificateServes(cert, settings.origin, nowMs))
			throw new HostingHostRefusal(
				`owner://${TLS_CERT_ENTRY} is not a current certificate for ${settings.origin}`,
				"Store a certificate that names the host in the origin and has not expired.",
			);
		return { settings, connectionString, token, tls: { key, cert }, databases };
	} finally {
		await sessions
			?.close()
			.catch(() =>
				input.log(
					"hobo serve hosting: the owner store did not confirm the sign-out",
				),
			);
	}
}

async function bodyOf(request: IncomingMessage): Promise<string | undefined> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const bytes = Buffer.from(chunk);
		size += bytes.length;
		if (size > CI_PLAN_MAX_BYTES) return undefined;
		chunks.push(bytes);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function answer(response: ServerResponse, status: number, body = "") {
	response
		.writeHead(status, {
			"cache-control": "no-store",
			"content-type": "application/json",
			...(status === 413 ? { connection: "close" } : undefined),
		})
		.end(body);
}

function readiness(billing: TenantBilling, tenant: string, now: () => number) {
	let checkedAt = Number.NEGATIVE_INFINITY;
	let checked = Promise.resolve(false);
	return () => {
		if (now() - checkedAt >= READY_FOR_MS) {
			checkedAt = now();
			checked = billing
				.readUsage({
					tenantId: parseTenantId(tenant),
					periodId: billingPeriod(now()).id,
				})
				.then(
					() => true,
					() => false,
				);
		}
		return checked;
	};
}

function repeat(task: (signal: AbortSignal) => Promise<void>, everyMs: number) {
	const stop = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = Promise.resolve();
	const run = () => {
		running = task(stop.signal).then(() => {
			if (!stop.signal.aborted) timer = setTimeout(run, everyMs);
		});
	};
	run();
	return async () => {
		stop.abort();
		clearTimeout(timer);
		await running;
	};
}

function drain(server: Server): Promise<void> {
	return new Promise((closed) => {
		const force = setTimeout(() => server.closeAllConnections(), DRAIN_MS);
		server.close(() => {
			clearTimeout(force);
			closed();
		});
	});
}

async function startHosting(
	input: HostingHostInput,
	closers: (() => Promise<void> | void)[],
): Promise<Omit<HostingServer, "close">> {
	const nowMs = input.nowMs ?? Date.now;
	const stored = await readStore(input, nowMs());
	const { settings, tls } = stored;
	const failed = (what: string) => (subject: string, message: string) =>
		input.log(`hobo serve hosting: ${what} ${subject} failed: ${message}`);
	const ledger = openPostgresTenantBilling({
		connectionString: stored.connectionString,
		...LEDGER_LIMITS,
	});
	closers.push(() => ledger.close());
	const { billing } = ledger;
	const endpoint = createCiPlanEndpoint({
		plan: hostedCiPlan(billing),
		token: stored.token,
		onFailure: failed("CI plan"),
	});
	await billing.initialize().catch(() => {
		throw new HostingHostRefusal(
			"the billing database did not answer",
			`Check the database that owner://${DATABASE_ENTRY} names, then start the host again.`,
		);
	});

	const dataDir = join(resolve(input.hoboHome), "hosting");
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const configure = input.configureHosting ?? withoutDeployments(nowMs);
	const runtime = await createProductionYardRuntime({
		dataDir,
		env: {},
		nowMs,
		configureHosting: async (ports) => ({
			...(await configure({ ...ports, tenant: settings.tenant })),
			billing,
		}),
	});
	closers.push(() => runtime.close());

	const ready = readiness(billing, settings.tenant, nowMs);
	const authority = new URL(settings.origin).host;
	const handle = async (request: IncomingMessage, response: ServerResponse) => {
		const path = request.url ?? "/";
		if (path === "/healthz") return answer(response, 200);
		if (path === "/readyz")
			return answer(response, (await ready()) ? 200 : 503);
		if (request.headers.host !== authority) return answer(response, 421);
		if (!path.startsWith(`${CI_PLAN_PATH}/`)) return answer(response, 404);
		const body = await bodyOf(request);
		if (body === undefined) return answer(response, 413);
		const { status, body: reply } = await endpoint({
			method: request.method ?? "",
			path,
			authorization: request.headers.authorization,
			body,
		});
		return answer(response, status, reply);
	};
	const server = createServer(
		{
			...tls,
			handshakeTimeout: 5_000,
			headersTimeout: 5_000,
			requestTimeout: 10_000,
		},
		(request, response) => {
			handle(request, response).catch(() => {
				if (response.headersSent) response.destroy();
				else answer(response, 500);
			});
		},
	);
	await new Promise<void>((bound, refused) => {
		server.once("error", refused);
		server.listen(input.port, input.host, () => {
			server.removeListener("error", refused);
			bound();
		});
	});
	const stopSampling = repeat(
		createStorageMeter({
			databases: stored.databases.map(({ tenantId, resource, url }) => ({
				tenantId,
				resource,
				measureBytes: () => postgresDatabaseBytes(url),
			})),
			billing,
			nowMs,
			onFailure: failed("storage usage of"),
		}),
		SAMPLE_EVERY_MS,
	);
	closers.push(async () => {
		await Promise.all([drain(server), stopSampling()]);
	});

	const { port } = server.address() as AddressInfo;
	const host = input.host.includes(":") ? `[${input.host}]` : input.host;
	return {
		url: `https://${host}:${port}`,
		port,
		runtime,
	};
}

export async function serveHosting(
	input: HostingHostInput,
): Promise<HostingServer> {
	const closers: (() => Promise<void> | void)[] = [];
	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= (async () => {
			for (const closer of closers.reverse()) await closer();
		})();
		return closing;
	};
	try {
		return { ...(await startHosting(input, closers)), close };
	} catch (error) {
		await close();
		throw error;
	}
}
