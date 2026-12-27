declare module "pg/lib/crypto/sasl" {
	export type SaslSession = {
		readonly mechanism: string;
		readonly response: string;
	};
	const sasl: {
		startSession(mechanisms: readonly string[]): SaslSession;
		continueSession(
			session: SaslSession,
			password: string,
			serverData: string,
		): Promise<void>;
		finalizeSession(session: SaslSession, serverData: string): void;
	};
	export default sasl;
}

declare module "pg/lib/crypto/utils" {
	const utils: {
		postgresMd5PasswordHash(
			user: string,
			password: string,
			salt: Buffer,
		): Promise<string>;
	};
	export default utils;
}
