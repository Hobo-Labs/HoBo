export interface CloudflareFlagshipBoolean {
    readonly bindleName: string;
    readonly resourceName: string;
    readonly enabled: boolean;
    readonly defaultValue: boolean;
}
export declare function cloudflareFlagshipResourceIds(bindleName: string, resourceName: string): Readonly<{
    app: `hobo-flag-app-${string}`;
    flag: `hobo-flag-${string}`;
}>;
export declare function captureCloudflareFlagshipFlags(input: readonly CloudflareFlagshipBoolean[] | undefined): readonly CloudflareFlagshipBoolean[];
