declare module "@hobo/repo-root" {
	export function repoPath(from: string | URL, ...segments: string[]): string;
	export function repoRoot(from: string | URL): string;
}
