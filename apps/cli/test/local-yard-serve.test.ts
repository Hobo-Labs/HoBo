import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindle } from "@hobo/bindles";
import { expect, it, onTestFinished } from "vitest";
import { serveBindleOnLocalYard } from "../src/local-yard-serve.js";

it("carries bodiless statuses and repeated cookies from a private API to the browser", async () => {
	const hoboHome = await mkdtemp(join(tmpdir(), "hobo-home-"));
	onTestFinished(() => rm(hoboHome, { recursive: true, force: true }));
	const definition = bindle("bodiless", (b) => {
		const api = b.api(
			() => (request: Request) =>
				new Response(null, {
					status: Number(new URL(request.url).pathname.slice(1)),
					headers: [
						["set-cookie", "a=1"],
						["set-cookie", "b=2"],
					],
				}),
		);
		const web = b
			.web(
				() => (request: Request) =>
					fetch(
						`${process.env.services__api__http__0}${new URL(request.url).pathname}`,
					),
			)
			.dependsOn(api);
		return { api, web };
	});
	const serve = await serveBindleOnLocalYard({
		projectDir: hoboHome,
		hoboHome,
		definition,
		port: 19000 + Math.floor(Math.random() * 1000),
	});
	onTestFinished(() => serve.close());

	for (const status of [204, 205, 304]) {
		const response = await fetch(`${serve.primaryUrl}/${status}`);
		expect(response.status).toBe(status);
		expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
	}
});
