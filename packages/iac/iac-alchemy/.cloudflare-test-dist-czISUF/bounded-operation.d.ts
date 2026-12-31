export interface BoundedDeadline {
    expired: boolean;
    readonly expiresAt: bigint;
    lastObserved: bigint;
    signalTimeout: (() => void) | undefined;
}
export type BoundedValue<T> = Readonly<{
    value: T;
}>;
export declare function boundedOperation<T>(deadline: BoundedDeadline, start: () => Promise<T>, onTimeout: () => void, isExpired: () => boolean, timeoutError: () => Error): Promise<BoundedValue<T>>;
