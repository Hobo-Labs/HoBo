import path from "node:path";
import { fileURLToPath } from "node:url";

export function cdProjectDir(): string {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	return path.basename(root) === "dist" ? path.dirname(root) : root;
}
