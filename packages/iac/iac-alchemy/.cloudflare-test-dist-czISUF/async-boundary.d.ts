export interface BoundaryBox<T> {
    readonly value: T;
}
export type BoundaryPending<T> = Promise<BoundaryBox<T>>;
export interface BoundaryDeferred<T> {
    readonly promise: BoundaryPending<T>;
    resolve(value: T): void;
    reject(reason: unknown): void;
}
export declare function createBoundaryDeferred<T>(): BoundaryDeferred<T>;
export declare function raceBoundary<T>(first: BoundaryPending<T>, second: BoundaryPending<T>): BoundaryPending<T>;
export declare function observeBoundary<T>(promise: BoundaryPending<T>, onValue: (value: T) => void, onError: () => void): void;
