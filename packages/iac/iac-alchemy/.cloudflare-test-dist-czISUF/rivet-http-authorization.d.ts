import { type BoundaryPending } from "./async-boundary.js";
export declare const RIVET_HTTP_AUTHORIZATION_TIMEOUT_MS = 10000;
export declare const RIVET_HTTP_AUTHORIZATION_CAPACITY = 128;
export interface RivetHttpAuthorizationDecision {
    readonly status: "allow" | "deny" | "unavailable";
    readonly expiresAt: number;
}
export declare function rivetHttpAuthorizationCurrent(decision: RivetHttpAuthorizationDecision): boolean;
export declare function createRivetHttpAuthorizationGate(timeoutMs: number): (decide: (current: () => boolean) => boolean | Promise<boolean>) => BoundaryPending<RivetHttpAuthorizationDecision>;
