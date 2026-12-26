import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toBinary } from "@bufbuild/protobuf";
import {
	SESSION_GRANT_CONTEXT,
	SessionGrantSchema,
	type SignedEnvelope,
	SignedEnvelopeSchema,
} from "@hobo/fleet-core";
import { MessageProviderPact, Pact } from "@pact-foundation/pact";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { BoundEndpoint, DuplexStream } from "../../src/endpoint.js";
import { createEndpointTransport } from "../../src/transport.js";
import { createTestDeviceKeys } from "../support/device-keys.js";
import { createFakeNetwork } from "../support/fake-network.js";

const provider = "FleetSessionPeer";
const OPENING = "the first frame of a session";
const ADMISSION = "the answer that admits a session";
const alpn = new TextEncoder().encode("hobo/fleet/1");
const network = createFakeNetwork();
const admission = { hex: "01" };

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function grantFor(acceptor: string): SignedEnvelope {
	return create(SignedEnvelopeSchema, {
		context: SESSION_GRANT_CONTEXT,
		keyId: "authority#1",
		payload: toBinary(
			SessionGrantSchema,
			create(SessionGrantSchema, {
				sessionId: "ses_1",
				acceptor: { transportIdentity: acceptor },
			}),
		),
		signature: new Uint8Array(64),
	});
}

function frameOf(grant: SignedEnvelope) {
	const body = toBinary(SignedEnvelopeSchema, grant);
	return {
		alpn: "hobo/fleet/1",
		hex: body.length.toString(16).padStart(8, "0") + hex(body),
	};
}

async function readFrame(stream: DuplexStream): Promise<Uint8Array> {
	let bytes = new Uint8Array();
	do {
		const chunk = await stream.read(64 * 1024);
		if (chunk.length === 0) throw new Error("the peer closed the stream");
		bytes = new Uint8Array(Buffer.concat([bytes, chunk]));
	} while (
		bytes.length < 4 ||
		bytes.length < 4 + Buffer.from(bytes).readUInt32BE()
	);
	return bytes;
}

const peer = createEndpointTransport({ relayUrls: [], binding: () => network });
const handled: string[] = [];
const subscription = peer.accept(
	async () => true,
	async (_stream, grant) => {
		handled.push(grant.sessionId);
	},
);

let raw: BoundEndpoint;
let peerId = "";
let dir = "";
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "fleet-session-pact-"));
	raw = await network.bind({
		secretKey: new Uint8Array(32).fill(9),
		relayUrls: [],
		alpn,
	});
	peerId = (await peer.start(createTestDeviceKeys())).transportIdentity;
});
afterAll(async () => {
	await subscription.stop();
	await peer.stop();
	await raw.close();
	await rm(dir, { recursive: true, force: true });
});

const interaction = () =>
	new Pact({
		consumer: "FleetSessionOtherPeer",
		provider,
		dir,
		logLevel: "error",
	}).addAsynchronousInteraction();

async function admittedBy(openingHex: string): Promise<string> {
	const stream = await (await raw.connect(peerId)).openStream();
	await stream.write(new Uint8Array(Buffer.from(openingHex, "hex")));
	return hex(await stream.read(1));
}

async function dialled(answerHex: string) {
	const dialling = peer.dial({
		grant: grantFor(raw.id),
		signal: new AbortController().signal,
	});
	const stream = await (await raw.accept())?.acceptStream();
	if (stream === undefined) throw new Error("the peer did not connect");
	const opening = await readFrame(stream);
	await stream.write(new Uint8Array(Buffer.from(answerHex, "hex")));
	const outcome = await dialling;
	if (outcome.ok) await outcome.value.close();
	return { opening, admitted: outcome.ok };
}

it("a peer admits a session on its first frame", async () => {
	const opening = frameOf(grantFor(raw.id));
	await interaction()
		.expectsToReceive(OPENING, (builder) => builder.withJSONContent(opening))
		.executeTest(async () => {
			expect(await admittedBy(frameOf(grantFor(peerId)).hex)).toBe(
				admission.hex,
			);
			expect(handled).toEqual(["ses_1"]);
		});
});

it("a peer starts a session on the admitting answer and on no other", async () => {
	await interaction()
		.expectsToReceive(ADMISSION, (builder) =>
			builder.withJSONContent(admission),
		)
		.executeTest(async () => {
			expect((await dialled(admission.hex)).admitted).toBe(true);
			expect((await dialled("00")).admitted).toBe(false);
		});
});

it("a peer sends that frame and that answer", async () => {
	const files = await readdir(dir);
	expect(files).toHaveLength(1);
	await new MessageProviderPact({
		provider,
		logLevel: "error",
		pactUrls: files.map((file) => join(dir, file)),
		messageProviders: {
			[OPENING]: async () => ({
				alpn: Buffer.from(network.bound.at(-1)?.alpn ?? []).toString(),
				hex: hex((await dialled(admission.hex)).opening),
			}),
			[ADMISSION]: async () => ({
				hex: await admittedBy(frameOf(grantFor(peerId)).hex),
			}),
		},
	}).verify();
});
