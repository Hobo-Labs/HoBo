export declare const rivetKvSchedule: typeof setTimeout;
export declare const rivetKvCancelTimer: typeof clearTimeout;
export declare function rivetKvDescriptor(value: unknown, enumerable?: boolean, configurable?: boolean, writable?: boolean): PropertyDescriptor;
export declare const RIVET_KV_NONTHENABLE: PropertyDescriptor;
export declare const RIVET_KV_ONCE: Readonly<AddEventListenerOptions>;
export declare function rivetKvPromise<T>(executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: unknown) => void) => void): Promise<T>;
export declare function rivetKvObserve<T>(pending: Promise<T>, onFulfilled: (value: T) => void, onRejected: (reason: unknown) => void): void;
export type RivetKvBox<T> = Readonly<{
    value: T;
}>;
export declare function rivetKvNative<T>(pending: Promise<T>): Promise<RivetKvBox<T>>;
export declare function rivetKvRace<T>(first: Promise<T>, second: Promise<T>): Promise<Readonly<{
    value: T;
}>>;
export declare function boundedRivetKvDecision(decide: () => boolean | Promise<boolean>, signal: AbortSignal, deadline: ReturnType<typeof rivetKvDeadline>, trackPending: (pending: Promise<boolean>) => Promise<boolean>): Promise<boolean>;
export declare function rivetKvDeadline(signal?: AbortSignal): Readonly<{
    expire(): void;
    expired(): boolean;
    remainingMs(): number;
}>;
export declare function retireRivetKvStream(body: ReadableStream<Uint8Array> | null): Promise<void>;
export declare function readRivetKvStream(body: ReadableStream<Uint8Array> | null, maximum: number, signal: AbortSignal, deadline: ReturnType<typeof rivetKvDeadline>): Promise<Uint8Array>;
