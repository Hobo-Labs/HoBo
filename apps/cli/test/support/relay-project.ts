import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export function createRelayProject(
	relayDir: string,
	linkModules: (target: string) => void,
	scratch = resolve(relayDir, "../../.tmp"),
): string {
	mkdirSync(scratch, { recursive: true });
	const project = mkdtempSync(join(scratch, "ci-relay-"));
	try {
		for (const declaration of [
			"src/bindle.ts",
			"vercel.json",
			...(existsSync(join(relayDir, "platform/yard.ts"))
				? ["platform/yard.ts", "platform/connections.ts"]
				: ["deploy/connections.ts"]),
			"deploy/delivery.ts",
			"deploy/yard.ts",
		]) {
			const target = join(project, declaration);
			mkdirSync(dirname(target), { recursive: true });
			copyFileSync(join(relayDir, declaration), target);
		}
		linkModules(join(project, "node_modules"));
		return project;
	} catch (error) {
		rmSync(project, { recursive: true, force: true });
		throw error;
	}
}

export function createRelayCheckout(
	relayDir: string,
	linkModules: (target: string) => void,
) {
	const scratch = resolve(relayDir, "../../.tmp");
	mkdirSync(scratch, { recursive: true });
	const root = realpathSync(mkdtempSync(join(scratch, "relay-checkout-")));
	try {
		mkdirSync(join(root, ".git"));
		const project = createRelayProject(relayDir, linkModules, root);
		return { root, project };
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
}
