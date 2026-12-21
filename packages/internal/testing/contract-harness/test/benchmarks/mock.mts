import assert from "node:assert/strict";
import { createMockProviderFromPact } from "../../dist/mock.js";
import { parsePactDocument } from "../../dist/pact.js";

for (const [size, routes] of [
	[1, 1],
	[160, 160],
	[160, 16],
] as const) {
	const pact = parsePactDocument({
		consumer: { name: "BenchmarkConsumer" },
		provider: { name: "BenchmarkProvider" },
		metadata: { pactSpecification: { version: "3.0.0" } },
		interactions: Array.from({ length: size }, (_, id) => ({
			description: `read item ${id}`,
			request: {
				method: "POST",
				path: `/items/${id % routes}`,
				headers: { accept: "application/json" },
				body: { id },
			},
			response: { status: 200, body: id },
		})),
	});
	const requests = pact.interactions.map(({ request }) =>
		structuredClone(request),
	);
	const rounds = 16000 / size;
	const samples: number[] = [];
	for (let trial = 0; trial < 18; trial++) {
		const start = performance.now();
		let matches = 0;
		for (let round = 0; round < rounds; round++) {
			const mock = createMockProviderFromPact(pact);
			for (const [id, request] of requests.entries()) {
				const answer = mock.handle(request);
				if (answer instanceof Promise)
					throw new Error("Benchmark requires a synchronous mock");
				if (answer.status === 200 && answer.body === id) matches++;
			}
		}
		const elapsed = performance.now() - start;
		assert.equal(matches, rounds * size);
		if (trial >= 3) samples.push(elapsed);
	}
	samples.sort((a, b) => a - b);
	process.stdout.write(
		`${JSON.stringify({ size, routes, requests: rounds * size, minMs: samples[0], medianMs: samples[7], p95Ms: samples[14] })}\n`,
	);
}
