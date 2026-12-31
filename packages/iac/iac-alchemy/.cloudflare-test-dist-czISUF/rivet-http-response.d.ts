export declare function rivetIsResponse(value: unknown): value is Response;
export declare function rivetProtectResponse(value: unknown): value is Response;
export interface RivetHttpOutcomes {
    readonly forbidden: Response;
    readonly authorizationNotStarted: Response;
    readonly authorizationPossiblyCompleted: Response;
    readonly authorizationDeniedPossiblyCompleted: Response;
    readonly applicationPossiblyCompleted: Response;
}
export declare function rivetCreateHttpNotStarted(): Response;
export declare function rivetCreateHttpOutcomes(): RivetHttpOutcomes;
