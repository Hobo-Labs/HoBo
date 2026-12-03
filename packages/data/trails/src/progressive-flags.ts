export type ProgressiveFlagPort = {
	define(input: {
		readonly key: string;
		readonly percentage: number;
		readonly enabled?: boolean;
		readonly defaultValue?: boolean;
		readonly metadata?: Readonly<Record<string, string>>;
	}): void;
};
