// Types for the SPR SDK's MPP and AP2 checks before paying.
import type { SprBook } from "./index.mjs";
export interface CheckAnswer { decision: "approve" | "decline"; id: string | null; reasons: string[]; [k: string]: unknown }
export type CheckRequest =
  | { protocol: "mpp"; challenge: string; terms: Record<string, any>; currency?: string }
  | { protocol: "ap2"; closed_mandate: Record<string, any>; open_mandate: Record<string, any> | null };
export type Check = (req: CheckRequest) => Promise<CheckAnswer> | CheckAnswer;
export declare class PaymentDeclinedByLuca extends Error { checkId: string | null; reasons: string[]; constructor(checkId: string | null, reasons: string[]) }
export declare function parseMppChallenge(header: string): Record<string, any>;
export declare function guardMppFetch(baseFetch: typeof fetch | undefined, options: { check: Check }): typeof fetch;
export declare function guardAp2(options: { check: Check }): (closedMandate: Record<string, any>, openMandate?: Record<string, any>) => Promise<CheckAnswer>;
export declare function lucaCheck(options: { url?: string; apiKey: string; intentId?: string; fetch?: typeof fetch }): Check;
export declare function bookCheck(book: SprBook, options?: { intentId?: string; currency?: string }): Check;
