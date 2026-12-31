export interface RivetHttpRetirement {
    request(request: Request): void;
    response(response: Response): void;
    transferResponse(response: Response, delivered: Response): void;
    quarantine(): void;
    onRelease(cleanup: () => void): void;
    retainSignal(): void;
    finish(): void;
}
export declare function createRivetHttpRetirementGate(): () => RivetHttpRetirement | undefined;
