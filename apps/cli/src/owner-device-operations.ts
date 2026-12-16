import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { applyEgressToProcess } from "@hobo/ci";
import { capabilityForTool, scopeAuthorizesCapability } from "@hobo/mcp";
import { isJsonObject } from "./json.js";
import { composeHoboMcp } from "./mcp-serve.js";
import { localOperatorAuth } from "./mcp-stdio.js";
import {
	CHOOSE_SECRET_STORE_TOOL,
	type ClientRequest,
} from "./mcp-store-choice.js";
import { type DeviceOptions, withOwnerDevice } from "./owner-device-host.js";
import { recoverStore } from "./owner-device-recovery.js";
import { checkoutHeadOf } from "./vercel-prebuilt.js";

export type { DeviceNotice } from "./owner-device-host.js";

async function verifyCheckout(cwd: string, revision: string) {
	const git = async (args: string[]) =>
		(
			await promisify(execFile)("git", args, {
				cwd,
				encoding: "utf8",
				timeout: 30000,
			})
		).stdout.trim();
	if (
		(await git(["rev-parse", "--show-prefix"])) !== "apps/relay/" ||
		(await checkoutHeadOf(cwd)) !== revision ||
		(await git([
			"status",
			"--porcelain",
			"--untracked-files=normal",
			"--ignore-submodules=none",
		]))
	)
		throw Error("A clean relay checkout at the approved revision is required.");
}

type Family = "ci";
type Invocation = { cwd: string; family: Family };
type Status = "connected" | "refused" | "running" | "failed" | "completed";

type Outcome = { ok: boolean; code: string };
export async function runPairedOperations(
	server: ReturnType<typeof composeHoboMcp>,
	scope: Invocation,
	request: ClientRequest,
	signal: AbortSignal,
	revision: string,
	report: (status: Status, code?: string) => void,
	check: () => Promise<void>,
) {
	if (!/^[0-9a-f]{40}$/.test(revision))
		throw Error("Expected a pinned Git revision.");
	const auth = localOperatorAuth();
	if (
		!scopeAuthorizesCapability(
			auth.scope,
			capabilityForTool(CHOOSE_SECRET_STORE_TOOL),
		) ||
		server.server.authorizeTool(scope.family, auth)
	)
		throw Error("Owner scope refused.");
	server.session.support = {
		formElicitation: true,
		urlElicitation: false,
		apps: false,
	};
	server.session.request = request;
	signal.throwIfAborted();
	const consent = await request("elicitation/create", {
		mode: "form",
		message: "Review the relay targets and revision above.",
		requestedSchema: {
			type: "object",
			properties: {
				approved: {
					type: "boolean",
					title: "Deploy preview and then production if preview qualifies",
				},
			},
			required: ["approved"],
		},
	});
	signal.throwIfAborted();
	if (
		!isJsonObject(consent) ||
		consent.action !== "accept" ||
		!isJsonObject(consent.content) ||
		consent.content.approved !== true
	)
		throw Error("Deployment declined.");
	const result = await recoverStore(request, signal, async (prompt) => {
		server.session.request = prompt;
		try {
			return await server.session.storeChoice?.callTool(
				CHOOSE_SECRET_STORE_TOOL,
				{ ...scope, reselect: true },
				{ formElicitation: true, apps: false },
				prompt,
			);
		} finally {
			server.session.request = request;
		}
	});
	signal.throwIfAborted();
	if (
		result?.structuredContent?.status !== "established" ||
		!server.sessions.status(scope.cwd, scope.family).established
	) {
		const detail = result?.structuredContent;
		const known = [
			"HOBO_CI_BITWARDEN_NEEDS_API_KEY",
			"HOBO_CI_BITWARDEN_API_KEY_REJECTED",
			"HOBO_CI_BITWARDEN_API",
			"HOBO_CI_BITWARDEN_ACCOUNT",
			"HOBO_CI_BITWARDEN_ORGANIZATION",
			"HOBO_CI_BITWARDEN_NOT_APPROVED",
			"HOBO_OWNER_STORE_UNAVAILABLE",
			"HOBO_OWNER_SESSION_CHANGED",
		].find((code) => code === detail?.code);
		report(
			"refused",
			known ??
				(detail?.status === "invalid"
					? "HOBO_STORE_INVALID"
					: detail?.status === "write-guard-unavailable"
						? "HOBO_STORE_GUARD"
						: "HOBO_OWNER_SIGN_IN"),
		);
		throw Error("Owner sign-in required.");
	}
	report("connected");
	const outcomes: Outcome[] = [];
	for (const target of ["preview", "production"]) {
		signal.throwIfAborted();
		if (!server.sessions.status(scope.cwd, scope.family).established)
			throw Error("Owner session closed.");
		await check();
		signal.throwIfAborted();
		report("running");
		signal.throwIfAborted();
		const response = await server.server.callTool(
			scope.family,
			{
				cwd: scope.cwd,
				args: [
					"deploy",
					"--ref",
					"main",
					"--sha",
					revision,
					"--target",
					target,
					"--build",
					"prebuilt",
					"--provision",
					"--wait",
				],
			},
			auth,
			{ signal },
		);
		const code = /^HOBO_[A-Z_]{1,80}$/.test(response.code)
			? response.code
			: "HOBO_RESULT";
		const ok = response.ok && code === "HOBO_CI_DEPLOYED";
		report(ok ? "completed" : "failed", code);
		outcomes.push({ ok, code });
		signal.throwIfAborted();
		if (!ok) throw Error("Owner operation failed.");
	}
	return outcomes;
}

export async function runOwnerDevice(
	options: Omit<DeviceOptions, "scope"> & {
		cwd: string;
		revision: string;
		report?: (status: Status, code?: string) => void;
	},
) {
	const cwd = realpathSync(options.cwd);
	const revision = options.revision;
	if (!/^[0-9a-f]{40}$/.test(revision))
		throw Error("Expected a pinned Git revision.");
	const check = () => verifyCheckout(cwd, revision);
	await check();
	const scope = [
		"HoBo CI relay · Vercel preview → production",
		cwd,
		`main @ ${revision}`,
		"Prebuilt deployment with provisioning and readiness checks",
	].join("\n");
	applyEgressToProcess(process.env);
	return withOwnerDevice(
		{ ...options, scope },
		async (request, signal, progress) => {
			const output = new Writable({
				write(_chunk, _encoding, done) {
					done();
				},
			});
			const mcp = composeHoboMcp({
				output,
				projectDir: cwd,
				remote: true,
				ephemeralOwner: true,
			});
			try {
				return await runPairedOperations(
					mcp,
					{ cwd, family: "ci" },
					request,
					signal,
					revision,
					(status, code) => {
						progress(`HoBo · ${status}${code ? ` · ${code}` : ""}`);
						options.report?.(status, code);
					},
					check,
				);
			} finally {
				await mcp.close();
				output.destroy();
			}
		},
	);
}
