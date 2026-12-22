import type { HoboAlchemyAuthCommandDeps } from "./login-command.js";
import type { OwnerStoreSessions } from "./owner-store-session.js";

export const HOBO_AUTH_SESSION_ENTRY = "HOBO_AUTH_SESSION_COOKIE";

const SIGNED_OUT = "signed-out";

export function ownerStoreAlchemyAuth(
	sessions: Pick<OwnerStoreSessions, "entries" | "status">,
	cwd: string,
): HoboAlchemyAuthCommandDeps | undefined {
	if (!sessions.status(cwd, "cd").established) return undefined;
	const entries = sessions.entries(cwd, "cd");
	return {
		resolveOwnerSecret: (name) => entries.read(name),
		sessionCustody: {
			async getSessionCookie() {
				const held = await entries.read(HOBO_AUTH_SESSION_ENTRY);
				return held === undefined || held === SIGNED_OUT ? null : held;
			},
			putSessionCookie: (cookie) =>
				entries.write(HOBO_AUTH_SESSION_ENTRY, cookie),
			clearSessionCookie: () =>
				entries.write(HOBO_AUTH_SESSION_ENTRY, SIGNED_OUT),
		},
	};
}
