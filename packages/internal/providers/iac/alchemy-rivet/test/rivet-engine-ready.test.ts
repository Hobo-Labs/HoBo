import { expect, it, vi } from "vitest";
import { startLocalRivetTestEngine } from "./support/rivet-test-engine.js";

it("starts a local engine when the caller disables Rust logs", async () => {
	vi.stubEnv("RUST_LOG", "off");
	try {
		const engine = await startLocalRivetTestEngine("hobo-rivet-ready-");
		try {
			const response = await fetch(`${engine.endpoint}/namespaces`, {
				headers: { authorization: `Bearer ${engine.token}` },
			});
			expect(response.status).toBe(200);
		} finally {
			await engine.stop();
		}
	} finally {
		vi.unstubAllEnvs();
	}
}, 40_000);
