// Types for the SPR SDK. See README.md.
import type { KeyObject } from "node:crypto";
import type { Seal, CoreCheck, SealCheck } from "@luca-network/spr";
export * as spr from "@luca-network/spr";

export declare const SDK_PRODUCER: { name: string; version: string };
export interface BookConfig {
  dir: string; agentId: string; entity: string; owner?: string | null; timeZone?: string;
  binding?: boolean; key?: KeyObject | string; now?: () => Date;
  /** Allow a book in a folder that syncs to the cloud (OneDrive, Dropbox, iCloud, Google Drive). Refused by default. */ allowSyncedFolder?: boolean; producer?: { name: string; version: string };
  /** Machine Payment Profile (RFC 0001): sealed only when set. entityIdentifier is "scheme:value", such as "lei:5493001KJTIIGC8Y1R12". */
  agentType?: string; agentProvider?: string; agentVersion?: string; entityType?: "organization" | "person" | string; entityIdentifier?: string | { scheme?: string; value: string };
}
export interface Check { check: string; ok: boolean; detail: string; severity?: "hard" | "note" }
export interface IntentInput {
  purpose: string; counterparty?: string; expected_amount_minor?: number; max_amount_minor?: number; currency?: string;
  rail?: string; rail_ref?: Record<string, string>; terms?: Record<string, unknown>; expires_in?: string; expires_in_hours?: number;
  /** What is being bought: a product, plan or service reference. */ product?: string;
}
export interface IntentReceipt {
  intent_id: string; decision: "none" | "within_mandate" | "outside_mandate"; authority: Authority; checks: Check[]; declared_at: string; expires_at: string; max_amount_minor: number | null;
  seal: Seal; binding: { scheme: string; nonce: string } | null;
}
/** "self-declared": the book's own mandate.json, written by whoever keeps the book. "none": no mandate.json. */
export type Authority = "self-declared" | "none";
export interface SettlementInput {
  /** ISO 8601 with its offset (Z or ±hh:mm); a time without one is refused. Omitted: the time of sealing, and the record says so. */
  rail: string; source_id: string;
  /** One payment within source_id, when the rail reference holds several (SPR 0.7.1): the transfer's log index in a batch transaction. 1 to 128 visible ASCII characters; a number is written as text. */
  source_item?: string | number;
  /** The authorization the purchase was made under, held by a platform or a mandate, as UCP's intent_reference names it.
   * For an AP2 purchase: ap2CheckoutMandateReference(presentation) from @luca-network/spr/ucp, the Checkout Receipt's reference. */
  authorization_reference?: { scheme: string; value: string };
  amount_minor: number; currency: string; occurred_at?: string; counterparty?: string;
  /** Only to correct a payment already sealed with different facts: the new version carries the reason. */
  correction?: { reason: string };
  intent_id?: string; memo?: string; state?: "cleared" | "pending"; direction?: "outflow" | "inflow"; nonce?: string | null;
  x402?: { authorization?: { nonce?: string } }; evidence?: Record<string, unknown>;
  /** Machine Payment Profile (RFC 0001), each sealed only when given. counterparty_id is "scheme:value", such as "domain:data.example". */
  network?: string; evidence_type?: "onchain" | "provider_reference" | string; settlement_provider?: string;
  /** Who confirmed the settlement (the rail, processor or facilitator): the record's settlement_grade becomes rail_confirmed (RFC 0009, proposed). */
  confirmed_by?: string;
  counterparty_type?: string; counterparty_id?: string | { scheme?: string; value: string }; receipt?: { ref?: string; sha256?: string; kind?: string };
}
/** "conflict": different facts for a payment already sealed, given without a correction. Nothing is sealed, and
 *  differs lists what differs. */
export interface SealResult {
  status: "recorded" | "new_version" | "unchanged" | "conflict"; record_id: string; within_consent?: boolean | null; binding?: string | null;
  checks?: Check[]; seal?: Seal; sealed?: false; differs?: { field: string; sealed: unknown; given: unknown }[]; how?: string;
}
export interface PaymentCheck { id: string; decision: "approve" | "decline"; authority: Authority; checks: Check[]; reasons: string[]; seal: Seal }
export interface Label { label_id: string; record_id: string; shared: any; shared_sha256: string; sign_this: string; signatures: any[]; state?: string }
export declare const PART_MAX_RECORDS: number;
export declare const PART_MAX_BYTES: number;
export interface RecordSummary { record_id: string; rail: string; amount_minor: number; currency: string; settled_on: string; counterparty: string | null; intent_id: string | null; within_consent: boolean | null; payload_sha256: string }
export interface IntentSummary { intent_id: string; status: "open" | "matched" | "expired" | "withdrawn"; purpose: string; counterparty: string | null; payee: any; max_amount_minor: number | null; currency: string | null; declared_at: string; expires_at: string; records: string[]; payload_sha256: string }
export declare class SprBook {
  constructor(cfg: BookConfig);
  readonly dir: string; readonly keyId: string;
  declare(input: IntentInput): IntentReceipt;
  recordIntent(input: IntentInput): IntentReceipt;
  nonceFor(intentId: string, seq?: number): `0x${string}`;
  checkPayment(input: { amount_minor: number; currency: string; counterparty?: string; intent_id?: string; nonce?: string | null;
  }): PaymentCheck;
  seal(input: SettlementInput): SealResult;
  recordSettlement(input: SettlementInput): SealResult;
  cancelIntent(intentId: string, reason: string): any;
  getIntent(intentId: string): any;
  label(recordId: string, opts: { counterparty: string; product?: { code: string; label: string } | null; tax?: { jurisdiction?: string; treatment?: string }; network?: string; service_period?: unknown }): Label;
  counterpartySignature(labelId: string, jwk: Record<string, any>, signature: string): Label;
  verifyRecord(recordId: string): SealCheck & { record_id: string; core_fields: CoreCheck; key_id: string; how_to_check: string };
  listRecords(opts?: { all?: boolean }): RecordSummary[];
  pageRecords(opts?: { all?: boolean; limit?: number; cursor?: string | null; from?: string; to?: string; rail?: string }): { records: RecordSummary[]; next_cursor: string | null };
  getRecord(recordId: string): { payload: any; seal: any; current: boolean; versions: string[] };
  listIntents(opts?: { status?: "open" | "matched" | "expired" | "withdrawn"; limit?: number; cursor?: string | null }): { intents: IntentSummary[]; next_cursor: string | null };
  exportPackage(outDir: string, opts?: { overwrite?: boolean }): { folder: string; files: string[]; verified: boolean; passed: number; failed: number };
  /** RFC 0003 (proposed): seals a statement of every record dated from `from` to `to` (YYYY-MM-DD), naming the statement before. */
  closePeriod(from: string, to: string, opts?: { reason?: string; /** The private key of a key given the closing role; finance's, never the agent's. */ closingKey?: string | import("node:crypto").KeyObject }): { status: "closed" | "restated" | "unchanged" | "changed"; period: any; seal?: any; sealed?: false; how?: string; closed_by?: string; closing_key?: boolean };
  /** RFC 0003 (proposed): give a key the closing role, from its public key. */
  addClosingKey(publicKey: string | import("node:crypto").KeyObject): { key_id: string; status: "added" | "unchanged"; role?: "closing" };
  periodPackFiles(from: string, to: string): Record<string, string>;
  exportPeriod(from: string, to: string, outDir: string, opts?: { overwrite?: boolean }): { folder: string; files: string[]; verified: boolean; passed: number; failed: number; within_consent: boolean; closed_by_closing_key: boolean };
  /** The book's payments as xBRL-CSV in the concepts of the draft Machine Payment Profile for XBRL GL. */
  exportXbrlCsv(outDir: string, opts?: { overwrite?: boolean }): { folder: string; files: string[]; rows: number; namespace: string };
  /** The book's public key, which finance registers with Luca once. */
  publicKey(): { key_id: string; public_pem: string; entity: string; agent_id: string };
  /** The book as a package: each file by name, as text, with a sealed manifest. */
  packageFiles(): Record<string, string>;
  /** Seals a set of package files with a manifest (part: which part of a larger book). */
  sealPackage(files: Record<string, string>, part?: { index: number; of: number } | null): Record<string, string>;
  /** The book in parts that each stand on their own (every version of a payment in one part); one part when it fits. */
  packageParts(opts?: PartOptions): Record<string, string>[];
  /** A new key for the book, handed over by the old one in keys.jsonl. Records sealed before stay checkable. */
  rotateKey(opts?: { key?: KeyObject | string; reason?: string }): { from: string; to: string; at: string; key_file: string | null; next: string };
  /** The book's keys as the document to publish at /.well-known/spr-keys.json (RFC 0008, proposed). */
  keysDocument(): { schema: string; entity: string; keys: Array<Record<string, any>> };
  /** Sends the book to Luca, which checks every seal before storing anything. url and apiKey default to LUCA_URL and LUCA_API_KEY. */
  sendToLuca(opts?: LucaOptions): Promise<LucaImport>;
  /** Asks Luca to accept this book's key for an entity, with a finance user's key. */
  registerWithLuca(opts: LucaOptions & { entityId: string; agentOnly?: boolean }): Promise<{ change: { id: string; status: string } }>;
}
export interface PartOptions { /** Default 4000 */ maxRecords?: number; /** Default 8 MiB */ maxBytes?: number }
export interface LucaOptions extends PartOptions { url?: string; apiKey?: string; fetch?: typeof fetch; /** Plain HTTP to this computer only, for local development. */ allowInsecureLocal?: boolean }
export declare function syncedFolderOf(dir: string): string | null;
export declare function lucaUrl(url: string, path: string, opts?: { allowInsecureLocal?: boolean }): URL;
export interface LucaImport {
  /** When the book went in parts: how many, and each part's own answer in results. */
  parts?: number; results?: LucaImport[];
  import_id: string; package_sha256: string; entity_id: string; checks: { passed: number; failed: number };
  records_in_package: number; current_records: number; created: number; versioned: number; unchanged: number; read_from_rail: number; differs_from_rail: number;
  /** Records sealed by a new key that waits for approval after a handover. */
  held_for_key_approval?: number; pending_keys?: { key_id: string; from: string; change_id: string }[]; next?: string;
  items: { spr_record_id: string; spr_payload_sha256: string; record_id: string | null; outcome: "created" | "versioned" | "unchanged" | "read_from_rail" | "held_for_key_approval";
    differs: { field: string; rail: unknown; spr: unknown }[] | null }[];
}
export interface SprTool { name: string; description: string; parameters: Record<string, any>; run(args: any): unknown }
export declare function sprTools(book: SprBook): SprTool[];
export declare function toOpenAIAgentsTools(book: SprBook, tool: (def: any) => any): any[];
export declare function toLangChainTools(book: SprBook, tool: (fn: any, def: any) => any): any[];
