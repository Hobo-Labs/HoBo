import type { OwnerChannel } from "@hobo/ci-cli";
import {
	type CommandModule,
	type CommandResult,
	withExecution,
} from "@hobo/commands";
import {
	createBoundedFetchTransport,
	type HttpTransport,
} from "@hobo-labs/core";
import { defaultHoboHome } from "./bare-metal-yard.js";
import {
	type PrepareServerAccess,
	serverAccessPreparer,
	shellSettings,
} from "./browserless-sign-in.js";
import {
	type DedicatedServerProvider,
	openServerRecord,
	provisionDedicatedServer,
	removeDedicatedServer,
	type ServerDeletion,
	ServerRefusal,
	type ServerTiming,
	serverNameOf,
} from "./dedicated-server.js";
import {
	DIGITALOCEAN_CREDENTIAL,
	openDigitalOcean,
} from "./dedicated-server-digitalocean.js";
import {
	openServersWithoutProject,
	readServerRecord,
	type ServerProject,
	type ServerRecord,
	type ServerSettings,
} from "./dedicated-server-journal.js";
import { usd } from "./dedicated-server-setup.js";
import { LIVE_EXECUTION } from "./execution.js";
import { type OpenOwnerSession, terminalSignIn } from "./local-containers.js";
import { type DeletionTerminal, ownerTerminal } from "./local-removal.js";
import type { AuthorizedOffer, OfferedServer } from "./offer-gate.js";
import {
	createOwnerStoreSessions,
	type OwnerStoreEntries,
} from "./owner-store-session.js";
import { loadServerSetup } from "./recipe-plane.js";

export interface ServerDependencies {
	readonly env?: NodeJS.ProcessEnv | undefined;
	readonly transport?: HttpTransport | undefined;
	readonly timing?: Partial<ServerTiming> | undefined;
	readonly ownerEntries?:
		| ((projectDir: string) => OwnerStoreEntries)
		| undefined;
	readonly openSession?: OpenOwnerSession | undefined;
	readonly progress?: ((message: string) => void) | undefined;
	readonly terminal?: DeletionTerminal | undefined;
	readonly prepareAccess?: PrepareServerAccess | undefined;
	readonly signInHome?: string | undefined;
	readonly ownerFor?:
		| ((projectDir: string) => OwnerChannel | undefined)
		| undefined;
}

type OpenProvider = typeof openDigitalOcean;

const PROVIDERS: ReadonlyMap<
	string,
	{ readonly credential: string; readonly open: OpenProvider }
> = new Map([
	[
		"digitalocean",
		{ credential: DIGITALOCEAN_CREDENTIAL, open: openDigitalOcean },
	],
]);

const instant = (ms: number) => new Date(ms).toISOString();

async function readCredential(
	projectDir: string,
	name: string,
	deps: ServerDependencies,
): Promise<string> {
	if (deps.ownerEntries)
		return usable(await deps.ownerEntries(projectDir).read(name));
	const session =
		deps.openSession?.() ??
		createOwnerStoreSessions({ signIn: terminalSignIn });
	try {
		const { status } = await session.establish(projectDir, "cd");
		if (status !== "established") return usable(undefined);
		return usable(await session.entries(projectDir, "cd").read(name));
	} finally {
		await session.close().catch(() => {
			deps.progress?.(
				"The owner store did not confirm that it ended this session. Its access expires by itself.",
			);
		});
	}
	function usable(value: string | undefined): string {
		if (value) return value;
		throw new ServerUnavailable(
			`The project's CD owner store did not return ${name}.`,
			`Connect the project's CD owner store and save the provider access token there as ${name}, then run this command again.`,
		);
	}
}

class ServerUnavailable extends Error {
	readonly remediation: string;
	constructor(message: string, remediation: string) {
		super(message);
		this.name = "ServerUnavailable";
		this.remediation = remediation;
	}
}

async function openProvider(
	project: ServerProject,
	providerId: string,
	deps: ServerDependencies,
): Promise<{ provider: DedicatedServerProvider; transport: HttpTransport }> {
	const known = PROVIDERS.get(providerId);
	if (!known)
		throw new ServerUnavailable(
			`HoBo cannot create a dedicated server on ${providerId}.`,
			"Review an offer for a provider that HoBo can create a server on.",
		);
	const transport =
		deps.transport ??
		createBoundedFetchTransport({ fetchImpl: globalThis.fetch });
	const token = await readCredential(
		project.projectDir,
		known.credential,
		deps,
	);
	try {
		const provider = await known.open({
			home: project.home,
			token,
			transport,
			now: deps.timing?.now ?? Date.now,
		});
		return { provider, transport };
	} catch (error) {
		if (error instanceof ServerRefusal) throw error;
		throw new ServerRefusal(
			"HOBO_SERVER_PROVIDER_UNREACHABLE",
			"HoBo could not read the provider account. Nothing was changed.",
			error,
		);
	}
}

const signInSteps = (settings: ServerSettings) =>
	[
		`When the server's setup is done, open its console in your provider's website and paste the lines below. They hold no secret. Then run \`hobo login${settings.HOBO_OIDC_PROVIDER_CLIENTS ? " <provider>` there with the provider you used on this computer," : "` there"} and approve its code from any device.`,
		shellSettings(settings),
	].join("\n");

function serverSummary({ hold, steps, closed }: ServerRecord) {
	return {
		provider: hold.providerId,
		region: hold.terms.region,
		size: hold.terms.size,
		heldUsdMicros: hold.heldUsdMicros,
		endsAt: instant(hold.endsAtMs),
		closed,
		mayBeBilled: [...steps]
			.filter(
				([, { state }]) =>
					state === "sent" || state === "unconfirmed" || state === "confirmed",
			)
			.map(([kind]) => kind),
	};
}

export const serverProject = (
	env: NodeJS.ProcessEnv | undefined,
	projectDir: string,
): ServerProject => ({ home: defaultHoboHome(env), projectDir });

function knownServerProject(
	env: NodeJS.ProcessEnv | undefined,
	projectDir: string,
): ServerProject | undefined {
	try {
		return serverProject(env, projectDir);
	} catch {
		return undefined;
	}
}

export async function standingServer(
	env: NodeJS.ProcessEnv | undefined,
	projectDir: string,
): Promise<ServerRecord | undefined> {
	const project = knownServerProject(env, projectDir);
	return project && openServerRecord(project);
}

const REMOVE =
	"Run `hobo down --delete` to remove the server and everything created with it.";
const RETRYABLE: ReadonlySet<string> = new Set([
	"HOBO_SERVER_BUSY",
	"HOBO_SERVER_CREATE_REFUSED",
	"HOBO_SERVER_CREATE_UNCONFIRMED",
	"HOBO_SERVER_OTHER_ACCOUNT",
	"HOBO_SERVER_PROVIDER_UNREACHABLE",
]);

function remedies(
	command: "up" | "down",
	code: string,
	record: ServerRecord | undefined,
): readonly string[] {
	const retry = [
		`Run \`hobo ${command === "down" ? "down --delete" : command}\` again to continue.`,
	];
	if (!RETRYABLE.has(code)) return record ? [REMOVE] : [];
	return command === "up" && record && !record.removing
		? [...retry, `If you no longer want it: ${REMOVE}`]
		: retry;
}

async function failure(
	command: "up" | "down",
	project: ServerProject,
	error: ServerRefusal | ServerUnavailable,
): Promise<CommandResult> {
	const unavailable = error instanceof ServerUnavailable;
	const record = await openServerRecord(project);
	return {
		ok: false,
		status: unavailable ? "unavailable" : "refused",
		code: unavailable ? "HOBO_SERVER_UNAVAILABLE" : error.code,
		message: `hobo ${command}: ${error.message}`,
		remediation: unavailable
			? [error.remediation]
			: remedies(command, error.code, record),
		data: {
			command,
			...(record ? { server: serverSummary(record) } : undefined),
		},
	};
}

export function serverPreview(server: OfferedServer): CommandResult {
	const { terms } = server;
	return {
		ok: true,
		status: "ok",
		code: "HOBO_OK",
		message: `hobo up --what-if would create one ${server.providerId} server: ${terms.size} in ${terms.region}, for up to ${usd(terms.maximumUsdMicros)} over ${terms.hours} hours`,
		data: { command: "up", whatIf: true, server: { ...terms } },
	};
}

export function refuseServerBroker(server: OfferedServer): CommandResult {
	return {
		ok: false,
		status: "usage_error",
		code: "HOBO_USAGE",
		message: `hobo up: the accepted offer creates a server on ${server.providerId}, so a broker cannot place it. Nothing was deployed.`,
		remediation: ["Run `hobo up` without a broker."],
		data: { command: "up" },
	};
}

export function refuseServerBudget(server: OfferedServer): CommandResult {
	return {
		ok: false,
		status: "refused",
		code: "HOBO_SERVER_BUDGET_UNSUPPORTED",
		message: `hobo up: this project needs a hosting budget, and HoBo cannot reserve a ${server.providerId} server in one yet. Nothing was created.`,
		remediation: [
			"Run `hobo offer withdraw`, or remove the hosting budget requirement for this project.",
		],
		data: { command: "up" },
	};
}

export async function deployServer(input: {
	readonly offer: AuthorizedOffer;
	readonly server: OfferedServer;
	readonly project: ServerProject;
	readonly dependencies: ServerDependencies;
}): Promise<CommandResult> {
	const { offer, server, project, dependencies: deps } = input;
	const deploymentId = serverNameOf(server.offerDigest);
	const lost = await refuseLostServer(project);
	if (lost) return lost;
	try {
		const setup = await loadServerSetup(
			project.projectDir,
			server.terms.setupDigest,
		);
		if (setup === undefined)
			throw new ServerRefusal(
				"HOBO_SERVER_SETUP_CHANGED",
				"The project no longer has the server setup that this offer names. Nothing was created.",
			);
		const { provider, transport } = await openProvider(
			project,
			server.providerId,
			deps,
		);
		const requireOffer = () => {
			if ((deps.timing?.now ?? Date.now)() >= server.expiresAtMs)
				throw new ServerRefusal(
					"HOBO_UP_OFFER_EXPIRED",
					"The accepted offer expired. Review and accept a new offer before renting a server.",
				);
		};
		let unprepared: string | undefined;
		const prepareAccess = async () => {
			const access = await (deps.prepareAccess ?? serverAccessPreparer())({
				server: deploymentId,
				projectDir: project.projectDir,
				env: deps.env ?? process.env,
				home: deps.signInHome,
				owner: deps.ownerFor?.(project.projectDir),
			}).catch(() => ({
				ok: false as const,
				message: "HoBo could not finish preparing the server's sign-in.",
				remediation: "Check access to Infisical, then run `hobo up` again.",
			}));
			if (access.ok) return access.settings;
			unprepared = `${access.message} ${access.remediation}`;
			throw new ServerUnavailable(
				`${access.message} HoBo sent no request for a server.`,
				access.remediation,
			);
		};
		requireOffer();
		const attempt = await offer.requested(server.target, deploymentId);
		const { record, ready } = await provisionDedicatedServer({
			project,
			provider,
			transport,
			requireOffer,
			offerDigest: server.offerDigest,
			terms: server.terms,
			setup,
			prepareAccess,
			timing: deps.timing ?? {},
			...(deps.progress ? { progress: deps.progress } : undefined),
		}).catch(async (error) => {
			if (unprepared !== undefined && !(await openServerRecord(project)))
				await attempt.refused();
			throw error;
		});
		if (ready) await offer.settled(server.target, deploymentId, "confirmed");
		const { hold, settings } = record;
		return {
			ok: true,
			status: ready ? "server_ready" : "server_starting",
			code: "HOBO_OK",
			message: [
				ready
					? `Created one ${hold.providerId} server: ${hold.terms.size} in ${hold.terms.region}.`
					: `The provider accepted one ${hold.providerId} server, but has not confirmed that it and its firewall are ready. Until it does, the server may accept ${hold.terms.publicWeb ? "other " : ""}inbound connections. Run \`hobo up\` again to check.`,
				ready
					? "The server runs its setup on first boot. HoBo cannot see that part, because it has no way to sign in to the server. Check it in the provider's console."
					: "The server runs its setup on first boot. Check it in the provider's console.",
				`Held for this server: ${usd(hold.heldUsdMicros)}, until ${instant(hold.endsAtMs)}.`,
				"The provider bills the server until `hobo down --delete` deletes it, also after that time.",
				...(settings
					? [signInSteps(settings)]
					: [`HoBo could not prepare the server's sign-in: ${unprepared}`]),
			].join("\n"),
			data: {
				command: "up",
				server: serverSummary(record),
				...(settings ? { serverSettings: settings } : undefined),
			},
		};
	} catch (error) {
		if (error instanceof ServerRefusal || error instanceof ServerUnavailable)
			return failure("up", project, error);
		throw error;
	}
}

export function refuseStandingServer(record: ServerRecord): CommandResult {
	const { hold } = record;
	return {
		ok: false,
		status: "refused",
		code: "HOBO_SERVER_STANDING",
		message: `hobo up: this project already has a ${hold.providerId} server from an offer that no longer applies. Its paid term ${Date.now() >= hold.endsAtMs ? "ended" : "ends"} at ${instant(hold.endsAtMs)}, and the provider bills it until it is deleted. Nothing was changed.`,
		remediation: [REMOVE],
		data: { command: "up", server: serverSummary(record) },
	};
}

async function withLostServers(
	result: CommandResult,
	home: string,
): Promise<CommandResult> {
	const { records, unreadable } = await openServersWithoutProject(home);
	const notices = [
		...records.map(lostServer),
		...(unreadable > 0
			? [
					`HoBo could not read ${unreadable} server record${unreadable === 1 ? "" : "s"} under ${home}/servers. Check your provider account for servers.`,
				]
			: []),
	];
	return notices.length === 0
		? result
		: { ...result, message: [result.message, ...notices].join("\n") };
}

const lostServer = ({ hold }: ServerRecord) =>
	`A ${hold.providerId} server from ${hold.projectDir} may still be billed, but that folder is gone. Put the project back there, then run \`hobo down --delete\` in it.`;

async function refuseLostServer(
	project: ServerProject,
): Promise<CommandResult | undefined> {
	if (await openServerRecord(project)) return undefined;
	const [lost] = (await openServersWithoutProject(project.home)).records;
	return (
		lost && {
			ok: false,
			status: "refused",
			code: "HOBO_SERVER_STANDING",
			message: `hobo up: HoBo created no server. ${lostServer(lost)}`,
			remediation: ["Remove the earlier server first, then run `hobo up`."],
			data: { command: "up", server: serverSummary(lost) },
		}
	);
}

export function withServerStatus(
	status: CommandModule<"status">,
	deps: Pick<ServerDependencies, "env"> = {},
): CommandModule<"status"> {
	return {
		...status,
		run: async (input) => {
			const project = knownServerProject(
				deps.env,
				input.context.projectDir ?? input.context.cwd,
			);
			const result = await status.run(input);
			if (project === undefined) return result;
			const record = await openServerRecord(project);
			if (record === undefined) return withLostServers(result, project.home);
			const { hold } = record;
			const server = serverSummary(record);
			const alone = result.status === "not_deployed";
			return {
				...result,
				...(alone ? { status: "server_rented" } : undefined),
				message: [
					`One ${hold.providerId} server: ${hold.terms.size} in ${hold.terms.region}. ${server.mayBeBilled.length > 0 ? `The provider may bill: ${server.mayBeBilled.join(", ")}. ` : ""}Its paid term ends at ${server.endsAt}. Run \`hobo down --delete\` to delete it.`,
					...(record.settings ? [signInSteps(record.settings)] : []),
					...(alone ? [] : [result.message]),
				].join("\n"),
				data: {
					...(result.data as object | undefined),
					server,
					...(record.settings
						? { serverSettings: record.settings }
						: undefined),
				},
			};
		},
	};
}

const unconfirmed = (message: string) =>
	new ServerRefusal(
		"HOBO_SERVER_DELETE_UNCONFIRMED",
		`${message} Nothing was removed, and the provider may still bill the server.`,
	);

function requireOwnerTerminal(terminal: DeletionTerminal): void {
	if (!terminal.interactive)
		throw unconfirmed(
			"Deleting needs the owner to confirm in a terminal. Run `hobo down --delete` in your own terminal.",
		);
}

async function confirmDeletion(
	{ record: { hold }, servers }: ServerDeletion,
	terminal: DeletionTerminal,
): Promise<void> {
	requireOwnerTerminal(terminal);
	const subject = servers > 1 ? `${servers} servers` : "server";
	const reference = hold.offerDigest.replace(/^sha256:/, "").slice(0, 8);
	const phrase = `delete ${subject} ${reference}`;
	const target =
		servers > 1
			? `all ${servers} ${hold.providerId} servers of this offer (${hold.terms.size} in ${hold.terms.region}) and all data on them`
			: `the ${hold.providerId} server (${hold.terms.size} in ${hold.terms.region}) and all data on it`;
	terminal.write(
		`This deletes ${target}, with the network and firewall. It cannot be undone.${servers === 0 ? " The provider lists no server right now, but one may still appear." : ""}\nTo keep everything, press Enter. The provider keeps billing it.`,
	);
	const answer = await terminal
		.question(`Type "${phrase}" to delete: `)
		.catch(() => "");
	if (answer.trim() !== phrase)
		throw unconfirmed("The confirmation did not match.");
}

async function downBesideServer(
	down: CommandModule<"down">,
	input: Parameters<CommandModule<"down">["run"]>[0],
	record: ServerRecord,
): Promise<CommandResult> {
	const server = serverSummary(record);
	const result = await down.run(input);
	if (result.status === "not_deployed")
		return {
			ok: false,
			status: "refused",
			code: "HOBO_SERVER_DELETE_REQUIRED",
			message: `hobo down: this project has a ${record.hold.providerId} server. Removing it deletes all data on it. Nothing was removed, and the provider keeps billing it.`,
			remediation: [
				"Copy the data you need off the server, then run `hobo down --delete`.",
			],
			data: { command: "down", server },
		};
	return {
		...result,
		message: `${result.message}\nHoBo kept the ${record.hold.providerId} server, and the provider keeps billing it. ${REMOVE}`,
		data: { ...(result.data as object | undefined), server },
	};
}

async function downWithoutServer(
	down: CommandModule<"down">,
	input: Parameters<CommandModule<"down">["run"]>[0],
	project: ServerProject,
): Promise<CommandResult> {
	const result = await down.run(input);
	return result.code === "HOBO_LOCAL_DELETE_UNAVAILABLE" &&
		(await readServerRecord(project))?.closed
		? {
				ok: true,
				status: "not_deployed",
				code: "HOBO_OK",
				message:
					"hobo down: HoBo already closed the rented server of this project, and there is no local container deployment to delete.",
				data: { command: "down" },
			}
		: result;
}

async function removeServer(
	down: CommandModule<"down">,
	input: Parameters<CommandModule<"down">["run"]>[0],
	project: ServerProject,
	record: ServerRecord,
	deps: ServerDependencies,
): Promise<CommandResult> {
	if (input.flags.whatIf)
		return {
			ok: true,
			status: "ok",
			code: "HOBO_OK",
			message: `hobo down --delete would delete the ${record.hold.providerId} server and all data on it`,
			data: {
				command: "down",
				whatIf: true,
				server: serverSummary(record),
			},
		};
	const terminal = deps.terminal ?? ownerTerminal(deps.env ?? process.env);
	try {
		if (serverSummary(record).mayBeBilled.includes("server"))
			requireOwnerTerminal(terminal);
		const { provider, transport } = await openProvider(
			project,
			record.hold.providerId,
			{ ...deps, progress: deps.progress ?? input.emitProgress },
		);
		const removed = await removeDedicatedServer({
			project,
			provider,
			transport,
			...(deps.timing ? { timing: deps.timing } : undefined),
			progress: deps.progress ?? input.emitProgress,
			confirm: (deletion) => confirmDeletion(deletion, terminal),
		});
		if (removed === undefined) return downWithoutServer(down, input, project);
		return {
			ok: true,
			status: "destroyed",
			code: "HOBO_OK",
			message: `${
				removed.created
					? `Deleted the ${record.hold.providerId} server, its disk, network and firewall. The provider still bills the time the server existed. HoBo keeps ${usd(record.hold.heldUsdMicros)} held until that charge is known.`
					: removed.released
						? "No server was created, so HoBo released the held amount."
						: `HoBo found no server in the account. The provider never confirmed the create request, so HoBo keeps ${usd(record.hold.heldUsdMicros)} held. Check the provider's bill.`
			}${removed.record.settings ? ` In Infisical, delete the server's machine identity ${removed.record.settings.INFISICAL_IDENTITY_ID}. Keep its project ${removed.record.settings.INFISICAL_PROJECT_ID} while you keep a backup from the server, because the backup's key is there.` : ""}`,
			data: { command: "down", server: serverSummary(removed.record) },
		};
	} catch (error) {
		if (error instanceof ServerRefusal || error instanceof ServerUnavailable)
			return failure("down", project, error);
		throw error;
	}
}

export function withServerDown(
	down: CommandModule<"down">,
	deps: ServerDependencies = {},
): CommandModule<"down"> {
	return {
		...down,
		run: async (input) => {
			const project = knownServerProject(
				deps.env,
				input.context.projectDir ?? input.context.cwd,
			);
			if (project === undefined) return down.run(input);
			const record = await openServerRecord(project);
			if (record === undefined)
				return withLostServers(
					await downWithoutServer(down, input, project),
					project.home,
				);
			if (input.flags.recovery?.length)
				return {
					ok: false,
					status: "usage_error",
					code: "HOBO_USAGE",
					message:
						"hobo down: a dedicated server does not take --recovery. Nothing was removed and the statement was not recorded.",
					remediation: [
						"Copy the data you need off the server, then run `hobo down --delete` without --recovery. It deletes the server and all data on it.",
					],
					data: { command: "down", server: serverSummary(record) },
				};
			if (!input.flags.delete && !input.flags.whatIf)
				return downBesideServer(down, input, record);
			return withExecution(
				"down",
				{
					...down,
					run: () => removeServer(down, input, project, record, deps),
				},
				({ data }) => (data?.server === undefined ? undefined : LIVE_EXECUTION),
			).run(input);
		},
	};
}
