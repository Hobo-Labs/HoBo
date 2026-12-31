import type { IacProgram } from "./port.js";
export interface CapturedAlchemyProgram {
    readonly program: Readonly<IacProgram>;
    readonly declarationPresence: "absent" | "present";
    readonly declarationDigest: string;
}
export declare function captureAlchemyProgram(input: IacProgram): CapturedAlchemyProgram;
