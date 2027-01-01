// Types for the SPR library (index.mjs). See SPEC.md for the format.
import type { KeyObject, JsonWebKey } from "node:crypto";

export declare const SPEC_VERSION: string;

export declare function canonicalize(value: unknown): string;
export declare function sha256Hex(data: string | Uint8Array): string;
export declare function payloadSha256(payload: unknown): string;
export declare function hashSourcePayload(value: unknown): string;
export declare const SOURCE_ITEM: RegExp;
export declare const REVERSE_DOMAIN: RegExp;
export declare const REFERENCE_VALUE: RegExp;
/** True when the value may be an authorization_reference: { scheme, value }, as UCP's intent_reference (SPR 0.7.2). */
export declare function isAuthorizationReference(value: unknown): boolean;
/** True when the value may be a source.item: 1 to 128 visible ASCII characters naming one payment within source.id (SPR 0.7.1). */
export declare function isSourceItem(value: unknown): boolean;

export type SealAlgorithm = "ed25519" | "ed25519-digest";
export interface Seal { payload_sha256: string; signature: string; key_id: string; algorithm: SealAlgorithm | string }
export interface SealLike { payload_sha256?: string; payloadHash?: string; payload_hash?: string; signature: string; key_id?: string; keyId?: string; algorithm?: string }
export interface SealCheck { ok: boolean; algorithm_known: boolean; hash_matches: boolean; signature_valid: boolean; key_matches: boolean }

export declare function keyIdFor(key: KeyObject | string): string;
export declare function publicKeyPemOf(key: KeyObject | string): string;
export declare const SEAL_DIGEST_PREFIX: string;
export declare const SEAL_ALGORITHMS: SealAlgorithm[];
export declare function digestMessage(hash: string): Buffer;
export declare function sealWith(payload: unknown, privateKey: KeyObject | string, options?: { algorithm?: SealAlgorithm; keyId?: string }): Seal;
export declare function normalizeSeal(seal: SealLike): Seal;
export declare function verifySeal(payload: unknown, seal: SealLike, publicKey: KeyObject | string | null, algorithm?: string): SealCheck;

export interface PathStep { sibling: string; side: "left" | "right" }
export declare function merkleRoot(leaves: string[]): string;
export declare function merklePath(leaves: string[], index: number): PathStep[];
export declare function rootFromPath(leaf: string, path: PathStep[]): string;
export declare function recordsRoot(records: { id: string; payload_sha256: string }[]): string;

export declare const INTENT_NONCE_SCHEME: string;
export declare function intentNonce(intentPayloadSha256: string, seq?: number): `0x${string}`;

export declare const LABEL_SCHEMA: string;
export declare function labelSharedSha256(shared: unknown): string;
export declare function labelSigningInput(labelId: string, sharedSha256: string): string;
export declare function jwkThumbprint(jwk: JsonWebKey | Record<string, any>): string;
export declare function checkPublicJwk(jwk: unknown): { kty: "OKP"; crv: "Ed25519"; x: string } | { kty: "EC"; crv: "P-256"; x: string; y: string };
export declare function signLabel(privateKey: KeyObject | string, labelId: string, sharedSha256: string): string;
export declare function verifyLabelSignature(jwk: JsonWebKey | Record<string, any>, labelId: string, sharedSha256: string, signature: string): boolean;

export interface CoreCheck { ok: boolean; problems: string[] }
export declare const RECORD_SCHEMA_PATTERN: RegExp;
export declare const INTENT_SCHEMA_PATTERN: RegExp;
export declare function checkRecord(payload: unknown): CoreCheck;
export declare function checkIntent(payload: unknown): CoreCheck;

export type ConsentRuleId = "C1" | "C2" | "C3" | "C4" | "C5" | "C6" | "C7" | "C8" | "C9" | "I1" | "B1" | "M1";
export interface RuleFinding { rule: string; name: string; record_id?: string; intent_id?: string; detail: string }
export interface PackageCheck { kind: "book" | "package"; ok: boolean; trust: "expected-key" | "untrusted" | "consistency-only"; signers: string[]; expected_keys: string[]; passed: number; failed: number; results: { what: string; ok: boolean; detail: string }[];
  /** RFC 0002 (proposed): payments that break a consent rule, rules the facts in the package cannot settle, and outflows with no intent. */
  consent: { ok: boolean; violations: RuleFinding[]; unverified: RuleFinding[]; no_intent: string[] };
  /** RFC 0003 (proposed): how many period statements the package holds, and those not closed by a closing key (rule P7). */
  periods: { statements: number; findings: ClosingFinding[] };
  /** RFC 0008 (proposed): seals that carry no weight under their key's window, and every anchor met. */
  key_windows: { findings: KeyWindowFinding[]; anchors: (AnchorCheck & { what: string; key_id: string })[]; tsa_certs: number };
  /** RFC 0009 (proposed): the current records by settlement grade, and the outflows below minGrade. */
  settlement: { counts: Record<"self_reported" | "rail_confirmed" | "rail_anchored", number>; min_grade: string | null; below: { record_id: string; grade: string; amount_minor: number; currency: string }[] } }
export declare const KEY_ROTATION_SCHEMA: "luca.key-rotation/0.1";
export declare function checkKeyHandover(row: any, keys: Map<string, any> | Record<string, any>): { ok: boolean; detail: string };
export declare const PACKAGE_FILES: string[];
export declare function checkRecordSet(payloads: any[]): { ok: boolean; problems: string[] };
/** expectedKeys: the company's public keys (PEM) or key IDs, from the company itself. Without them the result is consistency only. */
export declare function verifyPackage(read: (name: string) => Buffer | null, opts?: { expectedKeys?: string[]; buyerKeys?: string[]; /** Finance's public keys: every period statement must be sealed by one. */ closingKeys?: string[];
  /** RFC 0008 (proposed): the time-stamp authority certificates you trust, PEM or DER or X509Certificate. Without them no anchor proves a time. */
  tsaCerts?: (string | Buffer | import("node:crypto").X509Certificate)[];
  /** RFC 0008 (proposed): the company's published keys document, from its own domain. Its windows replace the package's own; its keys are the expected keys unless expectedKeys is given. */
  keysDocument?: { entity: string; keys: any[] } | null;
  /** RFC 0009 (proposed): list outflows below this settlement grade in settlement.below. */
  minGrade?: SettlementGrade | null }): PackageCheck;

// ---- RFC 0009 (proposed): settlement grade ----
export type SettlementGrade = "self_reported" | "rail_confirmed" | "rail_anchored";
export declare const SETTLEMENT_GRADES: SettlementGrade[];
export declare function settlementGradeRank(g: SettlementGrade | null | undefined): number;
/** The grade a record's facts support (self_reported where it states none or its claim fails), and any problems with its claim (rule G1). */
export declare function checkSettlementGrade(payload: any): { grade: SettlementGrade; stated: boolean; ok: boolean; problems: string[] };
export declare function settlementSummary(payloads: any[], minGrade?: SettlementGrade | null): PackageCheck["settlement"];
export declare function settlementLine(st: PackageCheck["settlement"] | null | undefined): string | null;

// ---- RFC 0008 (proposed): key windows and time anchors ----
export type AnchorOutcome = "absent" | "binding_failed" | "tsa_not_checked" | "tsa_invalid" | "verified";
export interface AnchorCheck { anchor: AnchorOutcome; anchor_time?: string; tsa_cert_sha256?: string; detail?: string }
export interface KeyWindowFinding { what: string; key_id: string; basis: "anchor" | "payload_time" | "none"; time: string | null; anchor: AnchorOutcome; detail: string }
export interface TimeAnchor { type: "rfc3161"; hash_algorithm?: "sha256"; hashed?: "payload_sha256"; token_der_base64: string }
export declare const KEY_REVOCATION_REASONS: ("key_compromise" | "superseded" | "cessation_of_operation" | "unspecified")[];
export declare const ANCHOR_OUTCOMES: AnchorOutcome[];
export declare const PAYLOAD_TIME_MEMBERS: Record<string, string>;
export declare const KEYS_DOCUMENT_SCHEMA: "luca.keys/0.1";
export declare const KEY_WINDOW_MEMBERS: ("not_before" | "retired_at" | "revoked_at" | "revocation_reason")[];
/** The time a sealed payload states for itself (intent declared_at, record occurred_at, ...), or null. */
export declare function payloadTimeOf(payload: any): string | null;
export declare function keyJwkOf(key: string | import("node:crypto").KeyObject): { kty: "OKP"; crv: "Ed25519"; x: string };
export declare function checkKeyWindow(row: any): { ok: boolean; problems: string[] };
export declare function hasKeyWindow(row: any): boolean;
/** The document to publish at https://<domain>/.well-known/spr-keys.json. */
export declare function buildKeysDocument(doc: { entity: string; keys: any[] }): { schema: "luca.keys/0.1"; entity: string; keys: any[] };
export declare function checkKeysDocument(doc: any): { ok: boolean; problems: string[] };
export declare function checkTimeAnchor(anchor: TimeAnchor | null | undefined, payloadHash: string | null, tsaCerts?: (string | Buffer | import("node:crypto").X509Certificate)[]): AnchorCheck;
export declare function sealWeight(args: { key: any; time?: string | null; anchor?: AnchorCheck; retiredBy?: string | null }): { weight: boolean; basis: "anchor" | "payload_time" | "none"; time: string | null; detail: string };
export declare function keyWindowSummary(kw: PackageCheck["key_windows"] | null | undefined, strict?: boolean): string | null;

// ---- RFC 0002 (proposed): consent rules a checker works out for itself ----
export declare const CONSENT_SKEW_SECONDS: 120;
export declare const CONSENT_RULES: Record<ConsentRuleId, { name: string; text: string }>;
export declare function payeeKey(v: string | { scheme?: string | null; value: string } | null | undefined): string | null;
export declare function currentVersions<T extends { record_id: string; supersedes?: string | null }>(payloads: T[]): T[];
export declare function checkConsent(set: { intents?: any[]; withdrawals?: any[]; records?: any[] }): { ok: boolean; violations: RuleFinding[]; misstated: RuleFinding[]; unverified: RuleFinding[]; no_intent: string[] };
/** The rules an outflow with no intent leaves unsettled. */
export declare const RULES_NEEDING_AN_INTENT: ConsentRuleId[];
/** RFC 0003 (proposed): a key the company gives one job. The only role is "closing", for period statements. */
export declare const KEY_ROLE_SCHEMA: "luca.key-role/0.1";
export declare const KEY_ROLES: ["closing"];
export declare function checkKeyRole(row: any, keys: Map<string, any> | Record<string, any>): { ok: boolean; detail: string };
export declare function keyRoleOf(keyId: string, keys: Map<string, any> | any[]): "closing" | "records";
export interface ClosingFinding { rule: "P7"; name: string; from: string; to: string; key_id: string; detail: string }
export declare function checkClosing(set: { keys?: any[]; statements?: { payload: any; seal: any }[]; records?: { payload: any; seal: any }[]; others?: { what: string; seal: any }[] }): { ok: boolean; findings: ClosingFinding[]; misused: { key_id: string; what: string }[] };
export declare function periodSummary(periods: { statements?: number; findings?: ClosingFinding[] }, strict?: boolean): string | null;
/** The last line a checker prints about consent, whatever its exit code. */
export declare function consentSummary(consent: { violations?: RuleFinding[]; unverified?: RuleFinding[]; no_intent?: string[] }, strict?: boolean): string;

// ---- RFC 0003 (proposed): period statements ----
export interface PeriodStatement { schema: "luca.period/0.1"; entity: string; from: string; to: string; time_zone: string; closed_at: string; version: number; supersedes: string | null;
  records: { count: number; root: string }; totals: { currency: string; direction: "inflow" | "outflow"; amount_minor: number; payments: number }[];
  previous: { sha256: string; to: string } | null; producer: unknown; reason?: string }
export declare const PERIOD_SCHEMA: "luca.period/0.1";
export declare const PERIOD_RULES: Record<"P1" | "P2" | "P3" | "P4" | "P5" | "P6", { name: string; text: string }>;
export declare function recordsInPeriod<T extends { settled_on?: string | null }>(payloads: T[], from: string, to: string): T[];
export declare function periodTotals(payloads: any[]): PeriodStatement["totals"];
export declare function buildPeriod(opts: { entity: string; from: string; to: string; timeZone?: string; records: any[]; previous?: PeriodStatement | null; closedAt: string; producer?: unknown; supersedes?: PeriodStatement | null }): PeriodStatement;
export declare function checkPeriod(period: unknown, records?: any[]): { ok: boolean; problems: { rule: string; name: string; detail: string }[] };
export declare function checkPeriodChain(periods?: PeriodStatement[]): { ok: boolean; problems: { rule: string; name: string; detail: string }[] };

// The network a payment settled on (SPR 0.6.1), as a CAIP-2 chain identifier such as eip155:8453.
export declare const CAIP2: RegExp;
export declare function checkSettlementNetwork(p: unknown): { network: string | null; ok: boolean; problems: string[] };
