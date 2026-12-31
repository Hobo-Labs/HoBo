import { type BoundaryPending } from "./async-boundary.js";
export interface RivetQueueTimers {
    readonly schedule: typeof setTimeout;
    readonly cancel: typeof clearTimeout;
}
export type RivetQueueTrack = <T>(pending: BoundaryPending<T>) => void;
export declare function captureRivetQueueTimers(): RivetQueueTimers;
export declare function rivetQueueObserveNative<T>(value: unknown, onUninspectable: () => void): BoundaryPending<T>;
export declare const RIVET_QUEUE_TIMEOUT_MS = 10000;
export declare const RIVET_QUEUE_CHUNK_BYTES = 65536;
export declare class RivetQueueStreamError extends Error {
    readonly code: "invalid" | "unverified" | "timeout" | "unavailable";
    constructor(code: "invalid" | "unverified" | "timeout" | "unavailable");
}
export declare function rivetQueueStreamErrorCode(value: unknown): RivetQueueStreamError["code"] | undefined;
export declare function cancelRivetQueueStream(body: ReadableStream<Uint8Array>): Promise<void>;
export declare function boundedRivetQueueDecision(decide: () => boolean | Promise<boolean>, signal: AbortSignal | undefined, trackPending?: RivetQueueTrack, timers?: RivetQueueTimers, markUncertain?: () => void): BoundaryPending<boolean>;
export declare function readRivetQueueStream(body: ReadableStream<Uint8Array> | null, maximum: number, signal?: AbortSignal, verifyDefaultStream?: () => boolean | Promise<boolean>, trackPending?: RivetQueueTrack, markUncertain?: () => void, withinDeadline?: () => boolean, timers?: RivetQueueTimers): BoundaryPending<Uint8Array>;
