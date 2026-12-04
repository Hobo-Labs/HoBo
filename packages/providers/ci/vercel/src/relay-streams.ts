export function streamsBody(pathname: string): boolean {
	return (
		pathname === "/sandbox/egress" ||
		pathname.startsWith("/sandbox/egress/") ||
		pathname === "/ci/internal/sandbox/quota" ||
		pathname === "/ci/internal/queue-wakeup"
	);
}
