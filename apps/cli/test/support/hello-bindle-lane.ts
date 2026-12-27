import {
	createVercelClient,
	type VercelFetch,
} from "@hobo/cloud-vercel/deployment-client";
import type { IacProgram } from "@hobo/control-plane";
import {
	type CloudflareFetch,
	createCloudflareClient,
} from "../../src/cloudflare-client.js";
import { createCloudflareDeployProvider } from "../../src/cloudflare-deploy-provider.js";

export interface LaneClock {
	readonly now: () => number;
	readonly wait: (ms: number) => Promise<void>;
}

const systemClock: LaneClock = {
	now: () => performance.now(),
	wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const READY_WITHIN_MS = 120_000;
const POLL_MS = 3_000;
const REQUEST_MS = 20_000;

const VERCEL_FILES = [
	[
		"api/hello.js",
		'export default (req, res) => res.json({ message: `hello, ${req.query.name ?? "world"}` });\n',
	],
	["package.json", '{"private":true,"type":"module"}\n'],
] as const;

class DeploymentEnded extends Error {}

function boundedFetch(
	url: string,
	init: {
		readonly method: string;
		readonly headers: Record<string, string>;
		readonly body?: string | FormData;
	},
): Promise<Response> {
	return globalThis.fetch(url, {
		...init,
		signal: AbortSignal.timeout(REQUEST_MS),
	});
}

function helloProgram(provider: string, runId: string): IacProgram {
	return {
		programId: `hello-bindle-${runId}`,
		deploymentId: `hello-bindle-${runId}`,
		resourceId: "service",
		provider,
		driver: provider,
		action: "apply",
		stackName: `hello-bindle-${runId}`,
	};
}

async function until(
	what: string,
	ready: () => Promise<boolean>,
	clock: LaneClock,
): Promise<void> {
	const deadline = clock.now() + READY_WITHIN_MS;
	let last: unknown;
	do {
		try {
			if (await ready()) return;
			last = undefined;
		} catch (cause) {
			if (cause instanceof DeploymentEnded) throw cause;
			last = cause;
		}
		await clock.wait(POLL_MS);
	} while (clock.now() < deadline);
	throw new Error(`${what} within ${READY_WITHIN_MS / 1000} s`, {
		cause: last,
	});
}

async function withTeardown(
	run: () => Promise<void>,
	teardown: () => Promise<void>,
): Promise<void> {
	let failure: { readonly cause: unknown } | undefined;
	try {
		await run();
	} catch (cause) {
		failure = { cause };
	}
	try {
		await teardown();
	} catch (cause) {
		throw failure === undefined
			? cause
			: new AggregateError(
					[failure.cause, cause],
					"the hello-bindle lane failed and so did its teardown",
				);
	}
	if (failure !== undefined) throw failure.cause;
}

export async function runCloudflareHelloBindle(input: {
	readonly token: string;
	readonly accountId: string;
	readonly runId: string;
	readonly fetch?: CloudflareFetch;
	readonly clock?: LaneClock;
}): Promise<void> {
	const { token, accountId, runId, clock = systemClock } = input;
	const fetch: CloudflareFetch = input.fetch ?? boundedFetch;
	const scriptName = `hobo-hello-bindle-${runId}`;
	const client = createCloudflareClient({ token, accountId, fetch });
	if (await client.scriptExists(scriptName))
		throw new Error(`the Worker ${scriptName} already exists`);
	const provider = createCloudflareDeployProvider({
		fixtureArtifact: true,
		token,
		accountId,
		scriptName,
		fetch,
	});
	await withTeardown(
		async () => {
			const { url } = await provider.apply(helloProgram("cloudflare", runId));
			if (!url) throw new Error("the account has no workers.dev subdomain");
			await until(
				`the Worker ${scriptName} did not answer /hello`,
				async () => {
					const answer = await fetch(`${url}/hello?name=${runId}`, {
						method: "GET",
						headers: {},
					});
					return (
						answer.status === 200 &&
						(await answer.text()) ===
							JSON.stringify({ message: `hello, ${runId}` })
					);
				},
				clock,
			);
		},
		() =>
			until(
				`the Worker ${scriptName} was not deleted`,
				async () => {
					await client.deleteWorker(scriptName);
					return true;
				},
				clock,
			),
	);
}

export async function runVercelHelloBindle(input: {
	readonly token: string;
	readonly teamId: string;
	readonly runId: string;
	readonly fetch?: VercelFetch;
	readonly clock?: LaneClock;
}): Promise<void> {
	const { token, teamId, runId, clock = systemClock } = input;
	const fetch: VercelFetch = input.fetch ?? boundedFetch;
	const projectName = `hobo-hello-bindle-${runId}`;
	const project = async (method: "GET" | "DELETE", ref: string) => {
		const { ok, status } = await fetch(
			`https://api.vercel.com/v9/projects/${encodeURIComponent(ref)}?teamId=${encodeURIComponent(teamId)}`,
			{ method, headers: { Authorization: `Bearer ${token}` } },
		);
		if (!ok && status !== 404)
			throw new Error(`Vercel answered ${status} to ${method} project`);
		return ok;
	};
	if (await project("GET", projectName))
		throw new Error(`the Vercel project ${projectName} already exists`);
	const client = createVercelClient({ token, teamId, fetch });
	const made = await client.createProject(projectName);
	if (!made.created)
		throw new Error(`the Vercel project ${projectName} already exists`);
	await withTeardown(
		async () => {
			const { id } = await client.createDeployment({
				name: projectName,
				project: made.id,
				files: VERCEL_FILES.map(([file, source]) => ({
					file,
					data: Buffer.from(source).toString("base64"),
					encoding: "base64" as const,
				})),
			});
			await until(
				"the Vercel deployment was not READY",
				async () => {
					const state = (await client.getDeployment(id))?.readyState;
					if (state === "ERROR" || state === "CANCELED")
						throw new DeploymentEnded(`the Vercel deployment ended ${state}`);
					return state === "READY";
				},
				clock,
			);
		},
		async () => {
			await until(
				`the Vercel project ${projectName} was not deleted`,
				async () => {
					await project("DELETE", made.id);
					return !(await project("GET", made.id));
				},
				clock,
			);
		},
	);
}
