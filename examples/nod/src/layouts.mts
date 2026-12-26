import { join } from "node:path";

export function exportLayout(home: string, id: string) {
	const root = join(home, "exports", "nod", id);
	return {
		root,
		journal: join(root, "journal"),
		assets: join(root, "assets"),
		sealed: join(root, "sealed"),
		work: join(root, "work"),
	};
}

export const upgradeLayout = (home: string) => {
	const root = join(home, "upgrades", "nod");
	return {
		root,
		journal: join(root, "journal"),
		assets: join(root, "assets"),
	};
};
