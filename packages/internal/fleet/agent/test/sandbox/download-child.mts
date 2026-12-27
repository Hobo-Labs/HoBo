import { createRegistryImageStore } from "../../src/sandbox/image.js";
import { provisionGvisor } from "../../src/sandbox/runtime-provision.js";

const [kind = "", cacheDir = ""] = process.argv.slice(2);
const layer = `sha256:${"0".repeat(64)}`;
const never = new Promise<never>(() => undefined);
setInterval(() => undefined, 60_000);

if (kind === "image")
	await createRegistryImageStore({
		cacheDir,
		fetch: async (url) =>
			String(url).includes("/blobs/")
				? never
				: Response.json({ layers: [{ digest: layer }] }),
	}).rootfs("registry.example/tool:1");
else
	await provisionGvisor({
		cacheDir,
		arch: "x86_64",
		fetch: async () =>
			new Response(
				new ReadableStream({
					start(body) {
						body.enqueue(new Uint8Array(1024));
					},
				}),
			),
	});
