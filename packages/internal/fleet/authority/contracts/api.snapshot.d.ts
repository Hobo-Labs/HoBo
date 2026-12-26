export type AuthorityRuntime = Readonly<{
    authority: EnrollmentAuthority;
    signIn: SignInPart;
    status: StatusFeed;
    ready(): boolean;
    start(): void;
    tickOnce(): Promise<void>;
    stop(): Promise<void>;
}>;
export type SignInPart = ReturnType<typeof createSignIn>;
export type StatusFeed = ReturnType<typeof createStatusFeed>;
export declare function backup(context: OpsContext, archivePath: string): Promise<Outcome<Readonly<{
    manifestDigest: string;
}>>>;
export type OpsContext = Readonly<{
    configPath: string;
    secrets: SecretsPort;
    now: Clock;
    log: FleetLog;
}>;
export type RotatableKey = "operator-signing" | "account-signing" | "scoped-observer" | "scoped-executor" | "scoped-dispatcher" | "token-signing" | "record-signing" | "witness";
export declare function restore(context: OpsContext, archivePath: string): Promise<Outcome<Readonly<{
    incarnation: number;
}>>>;
export declare function rotateKey(context: OpsContext, which: RotatableKey): Promise<Outcome<Readonly<{
    reached: "add" | "publish" | "switch" | "remove" | "done";
}>>>;
export declare function runCeremony(context: OpsContext): Promise<Outcome<Readonly<{
    operatorPublicKey: string;
    shares: readonly [
        string,
        string
    ];
}>>>;
export type AuthorityHttpOptions = Readonly<{
    runtime: AuthorityRuntime;
    issuer: string;
    sessionKey: Uint8Array;
    credentials: CredentialIssuer;
    store: FleetEventStore;
    registry: () => RegistryView;
    replay: ReplayStore;
    now: Clock;
    log: FleetLog;
    limits?: Partial<Readonly<Record<keyof typeof DEFAULT_LIMITS, number>>>;
}>;
export declare function createAuthorityHandler(options: AuthorityHttpOptions): (request: Request) => Promise<Response>;
export declare function createStatusFeed(options: Readonly<{
    store: FleetEventStore;
    now: Clock;
    log: FleetLog;
}>): Readonly<{
    record(component: "enrollment-api" | "nats-callout", up: boolean): void;
    tick(): Promise<void>;
}>;
