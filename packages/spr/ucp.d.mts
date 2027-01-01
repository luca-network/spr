// Types for the UCP intent_reference scheme network.luca.spr.intent-nonce.1.
export declare const UCP_INTENT_REFERENCE_SCHEME: "network.luca.spr.intent-nonce.1";
export interface IntentReference { scheme: string; value: string }
export interface IntentReferenceEvidence {
  intent: { payload: Record<string, unknown>; seal: Record<string, unknown> };
  seq: number;
  key_pem: string;
  withdrawals?: Array<{ payload: Record<string, unknown>; seal: Record<string, unknown> }>;
}
export interface IntentReferenceOrder { completed_at?: string; amount_minor?: number; currency?: string; payee?: string | null }
export interface IntentReferenceCheck {
  reference_check: "matched" | "scheme_not_this" | "malformed" | "record_not_produced" | "key_unavailable" | "not_the_companys_key"
    | "seal_invalid" | "intent_invalid" | "seq_missing" | "mismatch";
  in_force_check: "in_force" | "not_yet_declared" | "expired" | "withdrawn" | "outside_mandate_period" | "unresolved" | "not_evaluated";
  coverage_check: "within_limits" | "currency_differs" | "over_cap" | "payee_differs" | "unresolved" | "not_evaluated";
  problems: string[];
}
export declare const AP2_CHECKOUT_MANDATE_SCHEME: "network.luca.ap2.checkout-mandate.1";
/** The reference to a closed AP2 Checkout Mandate: the same value as AP2's Checkout Receipt reference. */
export declare function ap2CheckoutMandateReference(presentation: string): { scheme: "network.luca.ap2.checkout-mandate.1"; value: string };
export declare function intentReferenceFor(intentPayloadSha256: string, seq?: number): IntentReference;
export declare function checkIntentReference(input: { reference: IntentReference | null; evidence?: IntentReferenceEvidence | null; order?: IntentReferenceOrder | null }): IntentReferenceCheck;
