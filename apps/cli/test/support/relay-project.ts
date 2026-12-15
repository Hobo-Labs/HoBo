import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../../../..");
export const RELAY_DIR = join(repoRoot, "apps/relay");

export function createRelayProject(): string {
	const scratch = join(repoRoot, ".tmp");
	mkdirSync(scratch, { recursive: true });
	const project = mkdtempSync(join(scratch, "ci-relay-"));
	try {
		for (const declaration of [
			"src/bindle.ts",
			"deploy/connections.ts",
			"deploy/delivery.ts",
			"deploy/yard.ts",
		]) {
			const target = join(project, declaration);
			mkdirSync(dirname(target), { recursive: true });
			copyFileSync(join(RELAY_DIR, declaration), target);
		}
		symlinkSync(
			join(RELAY_DIR, "node_modules"),
			join(project, "node_modules"),
			"dir",
		);
		return project;
	} catch (error) {
		rmSync(project, { recursive: true, force: true });
		throw error;
	}
}
