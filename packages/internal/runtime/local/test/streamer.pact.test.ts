import { parseRunId, parseSeq, parseStreamName } from "@hobo/core";
import { describe, expect, it } from "vitest";
import pact from "../contracts/streamer-port.pact.json" with { type: "json" };
import { createLocalStreamer } from "../src/streamer/local-streamer.js";

type Recorded = (typeof pact.interactions)[number]["request"];

const BUFFER_LIMIT = 2;

function startRun(path: string) {
	const [, runId = ""] = /^\/streamer\/runs\/([^/]+)\//u.exec(path) ?? [];
	const streamer = createLocalStreamer({
		bufferLimit: BUFFER_LIMIT,
		runIdPrefix: "run",
	});
	const id = parseRunId(runId);
	return { streamer, id, run: streamer.createRun({ runId: id }) };
}

const PROVIDER_STATES = new Map<
	string,
	(started: ReturnType<typeof startRun>) => Promise<void>
>([
	[
		"run:logs-follow has written one boot line to logs",
		async ({ run }) => {
			await run.getWritable(parseStreamName("logs")).write({ line: "boot" });
		},
	],
	[
		"run:backpressure has an attached reader with a full buffer",
		async ({ run }) => {
			run.readable[Symbol.asyncIterator]();
			const stdout = run.getWritable(parseStreamName("stdout"));
			for (let written = 0; written < BUFFER_LIMIT; written += 1)
				await stdout.write(`chunk ${written}`);
		},
	],
	[
		"run:closed has been torn down",
		async ({ streamer, id }) => {
			streamer.teardownRun(id);
		},
	],
]);

async function answer(
	{ streamer, id, run }: ReturnType<typeof startRun>,
	{ body, path }: Recorded,
) {
	if (path.endsWith("/attach")) {
		const reader = streamer
			.getRun(id)
			.read({ fromSeq: parseSeq(body.fromSeq ?? 1) });
		for await (const frame of reader) return { frames: [frame] };
	}
	try {
		await run.getWritable(parseStreamName(body.stream ?? "")).write(body.chunk);
	} catch (error) {
		return error;
	}
	return undefined;
}

describe("streamer-port pact against the runtime-local Streamer", () => {
	it.each(pact.interactions)(
		"$description",
		async ({ providerState, request, response }) => {
			const prepare = PROVIDER_STATES.get(providerState);
			if (!prepare) throw new Error(`unknown state: ${providerState}`);
			const started = startRun(request.path);
			await prepare(started);
			expect(await answer(started, request)).toMatchObject(response.body);
		},
	);
});
