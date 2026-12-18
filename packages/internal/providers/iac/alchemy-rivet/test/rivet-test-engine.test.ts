import { expect, it } from "vitest";
import {
	type LocalRivetTestEngine,
	startLocalRivetTestEngine,
} from "./support/rivet-test-engine.js";

it("starts engines side by side on distinct loopback endpoints", {
	timeout: 100_000,
}, async () => {
	const engines: LocalRivetTestEngine[] = [];
	try {
		for (let index = 0; index < 4; index++)
			engines.push(
				await startLocalRivetTestEngine("hobo-rivet-engine-side-by-side-"),
			);
		const endpoints = engines.map((engine) => engine.endpoint);
		expect(new Set(endpoints).size).toBe(endpoints.length);
		const httpPorts = engines.map((engine) => engine.httpPort);
		expect(new Set(httpPorts).size).toBe(httpPorts.length);
		for (const engine of engines) {
			const response = await fetch(engine.endpoint, {
				signal: AbortSignal.timeout(5_000),
			});
			await response.arrayBuffer();
			expect(response.status).toBeGreaterThan(0);
		}
	} finally {
		await Promise.all(engines.map((engine) => engine.stop()));
	}
});
