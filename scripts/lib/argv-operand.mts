declare const argvOperandBrand: unique symbol;

export type ArgvOperand = string & { readonly [argvOperandBrand]: true };

export class ArgvOperandError extends TypeError {
	readonly value: string;

	constructor(value: string) {
		super(
			`a child-process operand must be non-empty and must not start with "-": ${JSON.stringify(value)}`,
		);
		this.name = "ArgvOperandError";
		this.value = value;
	}
}

export function argvOperand(value: string): ArgvOperand {
	if (value === "" || value.startsWith("-")) throw new ArgvOperandError(value);
	return value as ArgvOperand;
}
