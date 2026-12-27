import { randomInt } from "node:crypto";
import { realpathSync } from "node:fs";
import { Writable } from "node:stream";
import { hasSecretStoreLocator, showOwnerPage } from "@hobo/ci";
import { capabilityForTool, scopeAuthorizesCapability } from "@hobo/mcp";
import { z } from "zod";
import { isJsonObject, parseJsonObject } from "./json.js";
import { composeHoboMcp } from "./mcp-serve.js";
import { handleMcpMessage, localOperatorAuth } from "./mcp-stdio.js";
import {
	CHOOSE_SECRET_STORE_TOOL,
	type ClientRequest,
} from "./mcp-store-choice.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	ownerFailure,
} from "./owner-device-failure.js";
import { withOwnerDevice } from "./owner-device-host.js";
import { recoverStore } from "./owner-device-recovery.js";

type Family = "ci" | "cd";
const setupResult = z.object({
	ok: z.boolean(),
	status: z.string(),
	code: z.string(),
	message: z.string(),
	action: z.string().optional(),
});

class SetupRefusal extends OwnerDeviceFailure {
	constructor(readonly result: z.infer<typeof setupResult>) {
		super("HOBO_OWNER_OPERATION_FAILED");
	}
}

export async function completeOwnerHandoff(
	mcp: ReturnType<typeof composeHoboMcp>,
	family: Family,
	cwd: string,
	request: ClientRequest,
	signal: AbortSignal,
) {
	const check = () => {
		checkOwnerSignal(signal);
		if (realpathSync(cwd) !== cwd || hasSecretStoreLocator(cwd))
			throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
	};
	check();
	const auth = localOperatorAuth();
	const { session, server } = mcp;
	if (
		!scopeAuthorizesCapability(
			auth.scope,
			capabilityForTool(CHOOSE_SECRET_STORE_TOOL),
		) ||
		server.authorizeTool(family, auth) ||
		session.delegatedCd
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	const consent = await request("elicitation/create", {
		mode: "form",
		message:
			"Review the project and command. The store connection ends when setup finishes.",
		requestedSchema: {
			type: "object",
			properties: {
				approved: {
					type: "boolean",
					title: `Connect my store and run hobo ${family} up --hand-off, including deployment`,
				},
			},
			required: ["approved"],
		},
	});
	check();
	if (
		!isJsonObject(consent) ||
		consent.action !== "accept" ||
		!isJsonObject(consent.content) ||
		consent.content.approved !== true
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CONSENT_DECLINED");
	session.support = {
		formElicitation: true,
		urlElicitation: false,
		apps: false,
	};
	let reselect = false;
	const choice = await recoverStore(request, signal, async (prompt) => {
		check();
		const args = { family, cwd, reselect };
		reselect = true;
		session.privateRequest = prompt;
		try {
			return await session.storeChoice?.callTool(
				CHOOSE_SECRET_STORE_TOOL,
				args,
				{ formElicitation: true, apps: false },
				prompt,
			);
		} finally {
			session.privateRequest = request;
		}
	});
	await import("./typescript-loader.js");
	check();
	if (
		choice?.structuredContent?.status !== "established" ||
		!mcp.sessions.status(cwd, family).established
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_SIGN_IN");
	const reply = await handleMcpMessage(
		server,
		auth,
		JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: family, arguments: { cwd, args: ["up", "--hand-off"] } },
		}),
		session,
		signal,
	);
	const content = z
		.object({ content: z.tuple([z.object({ text: z.string() })]) })
		.parse(reply?.result);
	const result = setupResult.parse(parseJsonObject(content.content[0].text));
	if (!result.ok) throw new SetupRefusal(result);
	return result;
}

export async function runOwnerHandoff(
	family: Family,
	project: string,
	emit: (line: string) => void,
) {
	try {
		const cwd = realpathSync(project);
		const port = randomInt(49152, 65536);
		return await withOwnerDevice(
			{
				scope: `hobo ${family} up --hand-off\n${cwd}`,
				origin: `http://127.0.0.1:${port}`,
				port,
				localDesktop: true,
				privatePreview: true,
				announce: () => {},
				invite: (url) =>
					showOwnerPage({
						url,
						what: `HoBo ${family.toUpperCase()} owner sign-in`,
						handOff: true,
						emit,
						openBrowser: () => {},
					}),
			},
			async (request, signal) => {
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
					return await completeOwnerHandoff(mcp, family, cwd, request, signal);
				} finally {
					await mcp.close();
					output.destroy();
				}
			},
		);
	} catch (error) {
		if (error instanceof SetupRefusal) return error.result;
		const failure = ownerFailure(
			error instanceof Error ? error : undefined,
			"HOBO_OWNER_OPERATION_FAILED",
		);
		return {
			ok: false,
			status: "error",
			code: failure.code,
			message: failure.message,
		};
	}
}
