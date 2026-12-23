import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { repoPath } from "@hobo/repo-root";
import { expect, it, onTestFinished } from "vitest";
import { serveProjectOnLocalYard } from "../src/wasm-host.js";

const API = `
const cookies = [["set-cookie", "a=1"], ["set-cookie", "b=2"]];
export const api = async (request) => {
	const status = Number(new URL(request.url).pathname.slice(1));
	return status === 200
		? new Response(await request.arrayBuffer(), { status, headers: cookies })
		: new Response(null, { status, headers: cookies });
};
`;
const BINDLE = `
import { bindle } from "@hobo/bindles";
import { api } from "./api.mjs";

export default bindle("bodies", (b) => {
	const privateApi = b.api(() => api);
	const web = b
		.web(() => async (request) => {
			const { pathname } = new URL(request.url);
			const method = request.method;
			return fetch(\`\${process.env.services__api__http__0}\${pathname}\`, {
				method,
				...(method === "POST" ? { body: await request.arrayBuffer() } : {}),
			});
		})
		.dependsOn(privateApi);
	return { api: privateApi, web };
});
`;

it.each(["local", "cloud-native", "wasm"] as const)(
	"carries bodiless statuses, repeated cookies and raw bytes on the %s host",
	async (componentHost) => {
		const root = await mkdtemp(
			join(repoPath(import.meta.url, "apps/cli"), ".bodies-"),
		);
		onTestFinished(() => rm(root, { recursive: true, force: true }));
		await mkdir(join(root, "src"));
		await writeFile(join(root, "src/api.mjs"), API);
		await writeFile(join(root, "src/bindle.mjs"), BINDLE);
		await writeFile(join(root, "package.json"), '{"type":"module"}');
		const serve = await serveProjectOnLocalYard({
			projectDir: root,
			hoboHome: join(root, "home"),
			componentHost,
			port: 0,
		});
		onTestFinished(() => serve.close());

		for (const status of [204, 205, 304]) {
			const response = await fetch(`${serve.primaryUrl}/${status}`);
			expect(response.status).toBe(status);
			expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
		}
		const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
		const echoed = await fetch(`${serve.primaryUrl}/200`, {
			method: "POST",
			body: bytes,
		});
		expect(new Uint8Array(await echoed.arrayBuffer())).toEqual(bytes);
	},
	180_000,
);
