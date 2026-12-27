import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createMemoryKeyStore } from "@hobo/fleet-core/keys";
import { createDeviceHostAttestor, IdentityService } from "@hobo/identity-core";
import {
	createMonitoringVerifier,
	type HoboMcpServer,
	type ObservationProjections,
} from "@hobo/mcp";
import { type MonitorTarget, monitoringProfile } from "./local-observations.js";
import { listenOnLoopback, loopbackPort } from "./loopback-server.js";
import { handleMonitoringPost } from "./mcp-stdio.js";

const AUDIENCE = "hobo-mcp";
const AGENT = "monitor";
const RENEW_BEFORE_MS = 240000;
const MCP_PATH = "/mcp";

export const monitoringWorkloadSubject = (tenant: string) =>
	`spiffe://yard/${tenant}/agent/${AGENT}`;

async function enroll(tenant: string, operator: string, now: () => number) {
	const identity = new IdentityService({
		issuerUrl: "https://monitoring.hobo.localhost",
		genesisKeyId: randomUUID(),
	});
	const keys = await createMemoryKeyStore().open();
	const attestor = createDeviceHostAttestor(keys.sign);
	const measured = `sha256:${createHash("sha256")
		.update(await readFile(fileURLToPath(import.meta.url)))
		.digest("hex")}`;
	const issuedAt = new Date(now()).toISOString();
	const issued = await identity.issueSvidFromAttestation({
		attestationDocument: await attestor.createDocument({
			launchMeasurement: {
				runId: randomUUID(),
				tenant,
				parentPrincipal: { kind: "user", id: operator },
				codeVersion: { digest: measured, version: "1" },
				componentImageDigest: measured,
				hostId: keys.memberId,
				issuedAt,
				expiresAt: new Date(now() + identity.ttlSeconds * 1000).toISOString(),
				nonce: randomUUID(),
				isolationTier: "process",
			},
		}),
		requestedScope: { port: "hobo:mcp", resource: "tool:cd", verbs: ["call"] },
		audience: AUDIENCE,
		agentName: AGENT,
		hostPublicKeys: [
			{
				hostId: keys.memberId,
				keyId: keys.sign.keyId,
				verificationKey: keys.signPublicKey,
			},
		],
		knownImageDigests: [measured],
		now: issuedAt,
	});
	if (issued.status !== "issued")
		throw new Error(`The monitoring identity was refused: ${issued.reason}`);
	return { identity, issued };
}

export async function serveMonitoringHttp(options: {
	readonly server: HoboMcpServer;
	readonly target: MonitorTarget;
	readonly port: number;
	readonly tenant: string;
	readonly operator: string;
	readonly sources: readonly (keyof ObservationProjections)[];
	readonly version: () => Promise<string>;
	readonly isCurrent: (version: string) => boolean;
	readonly handOff: (line: string) => void;
	readonly now: () => number;
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	readonly signal: AbortSignal;
}): Promise<void> {
	const { server, target, tenant, sources, now, signal } = options;
	const { identity, issued } = await enroll(tenant, options.operator, now);
	let { svid, token } = issued;
	const listener = await listenOnLoopback(async (request) => {
		if (new URL(request.url).pathname !== MCP_PATH)
			return new Response(null, { status: 404 });
		const verifier = (version: string, isCurrent: () => boolean) =>
			createMonitoringVerifier(identity, {
				tenant,
				subject: svid.subject,
				identityId: svid.identityId,
				audience: AUDIENCE,
				profile: monitoringProfile(target),
				version,
				cwd: target.cwd,
				camp: target.camp,
				sources,
				isCurrent,
				now,
			});
		return handleMonitoringPost(request, server, async (received) => {
			if (!(await verifier("unread", () => true)(received))) return undefined;
			const version = await options.version();
			return verifier(version, () => options.isCurrent(version))(received);
		});
	}, options.port);
	const url = `http://127.0.0.1:${loopbackPort(listener)}${MCP_PATH}`;
	const handOff = () =>
		options.handOff(
			`${JSON.stringify({ url, bearer: token, expiresAt: svid.expiresAt })}\n`,
		);
	try {
		handOff();
		while (!signal.aborted) {
			await options
				.sleep(
					Math.max(0, Date.parse(svid.expiresAt) - RENEW_BEFORE_MS - now()),
					signal,
				)
				.catch(() => {});
			if (signal.aborted) break;
			const renewed = await identity.rotateSvid({
				identityId: svid.identityId,
				now: new Date(now()).toISOString(),
			});
			if (renewed.status !== "rotated")
				throw new Error(
					`The monitoring identity was not renewed: ${renewed.reason}`,
				);
			({ svid, token } = renewed);
			handOff();
		}
	} finally {
		identity.revokeSvid({
			identityId: svid.identityId,
			reason: "monitoring-stopped",
			now: new Date(now()).toISOString(),
		});
		listener.closeAllConnections();
		await new Promise((resolve) => listener.close(resolve));
	}
}
