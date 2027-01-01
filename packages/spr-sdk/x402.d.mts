// Types for the SPR SDK's x402 wrapper.
import type { SprBook, IntentReceipt, SealResult } from "./index.mjs";
export interface Signer { address: `0x${string}`; signTypedData(args: any): Promise<`0x${string}`> }
export interface IntentBinding {
  nonce: `0x${string}`; expiresAt?: string;
  check?: (req: { amount: string; payTo: string; asset: string; network: string; nonce: string | null }) => Promise<{ decision: "approve" | "decline"; reasons: string[]; id: string }> | { decision: "approve" | "decline"; reasons: string[]; id: string };
}
export declare class PaymentDeclinedByLuca extends Error { checkId: string; reasons: string[]; constructor(checkId: string, reasons: string[]) }
export declare class IntentBoundExactEvmScheme {
    readonly scheme: "exact"; findDefaultAsset: any; lastBound: boolean;
    constructor(signer: Signer, binding: IntentBinding);
    createPaymentPayload(x402Version: number, requirements: any, context?: any): Promise<any>;
}
export interface LucaOptions {
  purpose: string; max_amount_minor?: number; expected_amount_minor?: number; currency?: string; counterparty?: string;
  /** Who is to be paid, as scheme:value, such as wallet:0x…. Checked before anything is signed. */ payee_id?: string;
  /** An invoice is paid once. A second payment of the same invoice is declined. */ invoice_ref?: string;
  terms?: Record<string, unknown>; expires_in?: string;
}
/** Why a call that asked to pay did not seal a record. `record` stays null. `reason` is a sentence a caller can print. */
export interface PaymentFailure {
  code: string; http_status: number; reason: string;
  error_reason: string | null; error_message: string | null; network: string | null; transaction: string | null;
  details?: Record<string, unknown>;
}
export type LucaStatus = "paid" | "not_paid" | "free" | "unverified";
export type LucaResponse = Response & { luca?: { intent: IntentReceipt; record: SealResult | null; status: LucaStatus; failure: PaymentFailure | null } };
/** `true` reads Base and Base Sepolia on their public RPCs. `request` is an EIP-1193 request, for a node you run or for tests. */
export type VerifyOnChain = boolean | { rpcUrl?: string; request?: (args: { method: string; params?: unknown }) => Promise<unknown> };
export declare const X402_VERSION_RANGE: ">=2.28.0 <=2.33.0";
export declare const ONCHAIN_NETWORKS: Record<string, { chainId: number; name: string; rpcUrl: string }>;
export interface OnChainPayment {
  transaction: string; network: string; asset: string; payer: string; payee: string;
  nonce?: string | null; value?: string | null;
  /** The transfer's log index, to read one transfer of a batch transaction. Without it, two matching transfers give transfer_ambiguous. */
  logIndex?: number;
}
export interface OnChainVerified { ok: true; code: "verified"; chain: string; amount_minor: number; occurred_at: string; evidence: Record<string, unknown> }
export interface OnChainRejected { ok: false; code: string; reason: string; details?: Record<string, unknown> }
export declare function verifyOnChainSettlement(payment: OnChainPayment, option?: { rpcUrl?: string; request?: (args: { method: string; params?: unknown }) => Promise<unknown> }): Promise<OnChainVerified | OnChainRejected>;
export declare function withLuca(book: SprBook, options: { signer: Signer; fetch?: typeof fetch; bind?: boolean; verifyOnChain?: VerifyOnChain }):
  (input: RequestInfo | URL, init?: RequestInit & { luca?: LucaOptions }) => Promise<LucaResponse>;
