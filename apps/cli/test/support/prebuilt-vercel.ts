import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { VercelFetch } from "@hobo/cloud-vercel/deployment-client";
import type { JsonObject } from "../../src/json.js";
import type { VercelBuildCheckout } from "../../src/vercel-build-checkout.js";
import type { VercelBuildRunner } from "../../src/vercel-prebuilt.js";
export const fixtureCheckout: VercelBuildCheckout = async (cwd) => ({
	cwd,
	unchanged: async () => true,
	close: async () => {},
});
type Deployment = {
	uid: string;
	url: string;
	readyState: string;
	target: string;
	created: number;
	meta: Record<string, string>;
};

export const PROJECT_ID = "prj_relay";
export const STAGED_ID = "dpl_staged";
export const STAGED_URL = "https://hobo-ci-7f8x2k3p9-hobo-labs.vercel.app";

type StagedRecord = {
	commit?: string;
	project?: string;
	projectId?: string | null;
	target?: string;
	readRefusal?: number;
};

export function prebuiltVercel(
	initial: {
		production?: string;
		states?: readonly string[];
		record?: StagedRecord;
	} = {},
) {
	const states = initial.states ?? ["READY"];
	const record = initial.record ?? {};
	let reads = 0;
	const deployments: Deployment[] = [];
	const sent: string[] = [];
	const state = {
		production: initial.production ?? "dpl_live",
		deployments,
		sent,
	};
	const answer = (status: number, body: JsonObject) => ({
		ok: status >= 200 && status < 300,
		status,
		async text() {
			return JSON.stringify(body);
		},
		async json() {
			return body;
		},
	});
	const fetch: VercelFetch = async (url, init) => {
		const parsed = new URL(url);
		const path = parsed.pathname;
		state.sent.push(`${init.method} ${path}`);
		if (init.method === "POST" && path === "/v13/deployments")
			throw new Error("a prebuilt delivery never asks Vercel to build");
		if (
			init.method === "GET" &&
			(path === "/v9/projects/hobo-ci" || path === `/v9/projects/${PROJECT_ID}`)
		)
			return answer(200, {
				id: PROJECT_ID,
				name: "hobo-ci",
				targets: { production: { id: state.production } },
			});
		if (init.method === "GET" && path === "/v6/deployments")
			return answer(200, {
				deployments: state.deployments.filter(
					(entry) =>
						parsed.searchParams.get("target") === null ||
						entry.target === parsed.searchParams.get("target"),
				),
			});
		if (init.method === "GET" && path.startsWith("/v13/deployments/")) {
			const id = path.slice("/v13/deployments/".length);
			if (record.readRefusal !== undefined)
				return answer(record.readRefusal, {
					error: { code: "forbidden", message: "no read" },
				});
			const found = state.deployments.find((entry) => entry.uid === id);
			if (!found)
				return answer(404, { error: { code: "not_found", message: "no" } });
			const readyState =
				states[Math.min(reads, states.length - 1)] ?? found.readyState;
			reads += 1;
			return answer(200, {
				id: found.uid,
				name: record.project ?? "hobo-ci",
				...(record.projectId === null
					? undefined
					: { projectId: record.projectId ?? PROJECT_ID }),
				url: found.url.replace("https://", ""),
				readyState,
				target: record.target ?? found.target,
				meta: {
					...found.meta,
					...(record.commit !== undefined
						? { hoboSha: record.commit }
						: undefined),
				},
			});
		}
		if (path === `/v10/projects/${PROJECT_ID}/env`)
			return init.method === "GET"
				? answer(200, { envs: [] })
				: answer(200, { created: {} });
		const promote = path.match(/^\/v10\/projects\/([^/]+)\/promote\/([^/]+)$/);
		if (init.method === "POST" && promote) {
			state.production = promote[2] ?? "";
			return answer(201, {});
		}
		const rollback = path.match(/^\/v1\/projects\/([^/]+)\/rollback\/([^/]+)$/);
		if (init.method === "POST" && rollback) {
			state.production = rollback[2] ?? "";
			return answer(201, {});
		}
		return answer(404, { error: { code: "not_found", message: "no" } });
	};
	return { fetch, state };
}

export function packagedBinding(cwd: string, bundle: string, name: string) {
	return join(
		cwd,
		".vercel/output/functions/api",
		`${name}.func`,
		relative(cwd, bundle),
	);
}

export function fakeVercelBuild(
	vercel: ReturnType<typeof prebuiltVercel>,
	bundle?: string,
) {
	const runs: { args: readonly string[]; cwd: string }[] = [];
	const bundled: (string | undefined)[] = [];
	const run: VercelBuildRunner = async (args, options) => {
		runs.push({ args, cwd: options.cwd });
		if (args[0] === "build")
			bundled.push(
				bundle !== undefined && existsSync(bundle)
					? readFileSync(bundle, "utf8")
					: undefined,
			);
		if (args[0] === "build" && bundle && existsSync(bundle)) {
			for (const name of [
				"relay",
				"intake",
				"queue",
				"plan-usage",
				"lease-steps",
			]) {
				const target = packagedBinding(options.cwd, bundle, name);
				mkdirSync(dirname(target), { recursive: true });
				copyFileSync(bundle, target);
			}
		}
		if (args[0] === "deploy") {
			const meta: Record<string, string> = {};
			args.forEach((arg, index) => {
				const value = args[index + 1];
				if (arg === "--meta" && value !== undefined) {
					const at = value.indexOf("=");
					meta[value.slice(0, at)] = value.slice(at + 1);
				}
			});
			vercel.state.deployments.push({
				uid: STAGED_ID,
				url: STAGED_URL,
				readyState: "READY",
				target: "production",
				created: 1_794_600_000_000,
				meta,
			});
			return {
				code: 0,
				stdout: `${STAGED_URL}\n`,
				stderr: "",
			};
		}
		return { code: 0, stdout: "", stderr: "" };
	};
	return { run, runs, bundled };
}
