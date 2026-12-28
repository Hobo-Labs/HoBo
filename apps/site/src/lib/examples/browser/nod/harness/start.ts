import type { Harnesses } from "@hobo/ai/model-router";
import { type HarnessId, harnesses } from "@hobo/ai/models";
import { type NodMachine, nodRoot, type Pinned, sh } from "../guest.js";

export type HarnessAssets = Record<HarnessId, Pinned>;

export function installHarness(id: HarnessId, sha256: string, source: string) {
	const home = `${nodRoot}/harness/${id}`;
	return [
		"set -e",
		`rm -rf ${home}`,
		`mkdir -p ${home} ${nodRoot}/harness/work`,
		`tar -xzf ${source} -C ${home}`,
		`printf '%s' '${sha256}' > ${home}/installed`,
		`chown -R user:user ${nodRoot}/harness`,
		"sync",
	].join("\n");
}

export function harnessStarter(
	vm: NodMachine,
	assets: HarnessAssets,
	download: (name: string, asset: Pinned) => Promise<Uint8Array>,
	report: (text: string) => void,
	wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
): Harnesses {
	const running = new Map<HarnessId, Promise<void>>();
	async function launch(id: HarnessId) {
		const { name, port } = harnesses[id];
		const home = `${nodRoot}/harness/${id}`;
		const { sha256 } = assets[id];
		const installed = await sh(vm, `cat ${home}/installed 2>/dev/null || true`);
		if (installed !== sha256) {
			report(`Downloading ${name}…`);
			const at = `/mnt/hobo-${id}`;
			const mount = await vm.mount(at, {
				"harness.tgz": await download(name, assets[id]),
			});
			try {
				await sh(vm, installHarness(id, sha256, `${at}/harness.tgz`));
			} finally {
				await mount.unmount();
			}
		}
		report(`Starting ${name}…`);
		const child = await vm.spawn(
			`${nodRoot}/node/node`,
			["--", `${home}/${id}.mjs`],
			{
				pty: false,
				user: "user",
				env: {
					NODE_ENV: "production",
					HOME: `${nodRoot}/harness`,
					HOBO_HARNESS_WORKSPACE: `${nodRoot}/harness/work`,
				},
			},
		);
		let stopped = false;
		for (const stream of [child.stdout, child.stderr])
			void stream.pipeTo(new WritableStream()).catch(() => undefined);
		void child.ended.then(() => {
			stopped = true;
			running.delete(id);
		});
		for (let attempt = 0; attempt < 300 && !stopped; attempt++) {
			const ready = await vm.fetch(`http://127.0.0.1:${port}/`).then(
				(response) => response.ok,
				() => false,
			);
			if (ready) return report("");
			await wait(1000);
		}
		throw new Error(`${name} could not start in this browser.`);
	}
	async function start(id: HarnessId) {
		const started = running.get(id) ?? launch(id);
		running.set(id, started);
		try {
			await started;
		} catch (error) {
			running.delete(id);
			report("");
			throw error;
		}
	}
	return {
		start,
		async ask(id, body, signal) {
			await start(id);
			return vm.fetch(
				`http://127.0.0.1:${harnesses[id].port}/v1/chat/completions`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body,
					signal,
				},
			);
		},
	};
}
