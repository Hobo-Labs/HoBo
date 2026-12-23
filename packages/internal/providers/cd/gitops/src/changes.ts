import type { FileChange, GitHostClient, RemoteFile } from "./hosts/index.js";
import type { RenderedFile } from "./render.js";
import {
	applyManifestUpdateStep,
	type ManifestUpdateStep,
} from "./updaters.js";

export type PublicationChanges = Readonly<{
	files?: readonly RenderedFile[];
	updates?: readonly ManifestUpdateStep[];
}>;

export async function changesAtRef(
	host: GitHostClient,
	ref: string,
	{ files = [], updates = [] }: PublicationChanges,
): Promise<readonly FileChange[]> {
	const existing = new Map<string, RemoteFile | undefined>();
	const next = new Map<string, string>();
	const read = async (path: string) => {
		if (!existing.has(path)) existing.set(path, await host.read(path, ref));
		return existing.get(path);
	};
	for (const file of files) {
		await read(file.path);
		next.set(file.path, file.content);
	}
	for (const step of updates) {
		const remote = await read(step.path);
		next.set(
			step.path,
			applyManifestUpdateStep(
				next.get(step.path) ?? remote?.content ?? "",
				step,
			),
		);
	}
	const changes: FileChange[] = [];
	for (const [path, content] of next) {
		const remote = existing.get(path);
		if (remote?.content === content) continue;
		changes.push({
			path,
			content,
			exists: remote !== undefined,
			...(remote?.blobId ? { blobId: remote.blobId } : undefined),
			...(remote?.lastCommitId
				? { lastCommitId: remote.lastCommitId }
				: undefined),
		});
	}
	return changes;
}
