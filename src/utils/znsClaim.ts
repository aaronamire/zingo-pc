// Claiming a Zcash Name from this wallet.
//
// A claim is an ordinary shielded payment to the ZNS treasury whose memo reads
// `ZNS:claim:<term>:<name>:<address>`. The mint (zcashme/zns-mint) watches the
// treasury, and when the payment covers the price it registers the name to the
// address in the memo. This file builds that payment and nothing else. The
// payment itself goes through the normal Send screen, so the user reviews it
// and it leaves over the same route as any other payment.
//
// Nothing here makes a request. Whether a name is free comes from the name list
// already downloaded over Nym (public/znsDirectory.js), and the price comes
// from the mint's published table and the ZEC price the wallet already fetches
// over Nym. So no server learns which name the user is thinking of until the
// claim itself arrives at the treasury, encrypted, as every claim does.
//
// The mint's rules, read from zcashme/zns-mint (mint/src/treasury/pricing.rs,
// mint/src/main.rs, mint/src/note.rs):
// - The price is in US dollars by name length, per year, or four years' worth
//   for a name that never expires.
// - The dollar rate is the most favourable to the buyer of the mint's last 120
//   price readings. A payment below the price is refunded less 0.001 ZEC.
//   A payment above it is kept whole: there is no change.
// - A name that is taken, already being claimed, or reserved for a Zcash.me
//   profile holder is refunded less 0.001 ZEC.

/** Dollars a year for a name of 1, 2, … 9 characters; longer names cost the minimum. */
const ANNUAL_USD = [12_480, 2_720, 920, 472, 188, 112, 48, 32, 24];
const MINIMUM_ANNUAL_USD = 18;
const FOREVER_MULTIPLE = 4;

/** Zatoshis in one ZEC. */
const COIN = 100_000_000;
/** What the mint keeps from a refund: its challenge fee, 0.001 ZEC. */
export const ZNS_REFUND_FEE_ZEC = 0.001;
/**
 * Added on top of the price at the wallet's rate, for the mint's rate being a
 * little different from ours. Small, because the mint keeps any overpayment.
 */
export const ZNS_PRICE_MARGIN = 0.02;
/** A memo holds 512 bytes. */
const MEMO_MAX_BYTES = 512;

/** What the app lets a user claim; the mint also accepts 63, the renderer's lookups stop at 62. */
const CLAIM_NAME_RE = /^[a-z0-9]{1,62}$/;

export const ZNS_TERMS = ["1y", "2y", "5y", "forever"] as const;
export type ZnsTerm = (typeof ZNS_TERMS)[number];

const yearsOf = (term: ZnsTerm): number | null => (term === "forever" ? null : Number(term.slice(0, -1)));

/** The mint's dollar price for `name` held for `term`. */
export function claimPriceUsd(name: string, term: ZnsTerm): number {
  const annual = name.length <= ANNUAL_USD.length ? ANNUAL_USD[name.length - 1] : MINIMUM_ANNUAL_USD;
  const years = yearsOf(term);
  return years === null ? annual * FOREVER_MULTIPLE : annual * years;
}

/**
 * Zatoshis to pay for `usd` at `zecPriceUsd` dollars per ZEC, computed as the
 * mint computes it (whole zatoshis per dollar, rounded up), plus the margin.
 * Null without a usable price.
 */
export function claimPriceZats(usd: number, zecPriceUsd: number): number | null {
  if (!(zecPriceUsd > 0) || !Number.isFinite(zecPriceUsd) || !(usd > 0)) return null;
  const zatsPerUsd = Math.ceil(COIN / zecPriceUsd);
  return Math.ceil(usd * zatsPerUsd * (1 + ZNS_PRICE_MARGIN));
}

export const zatsToZec = (zats: number): number => zats / COIN;

/** Why a claim can't be built, as a translation key under `znsclaim.`. */
export type ClaimProblem = "invalid-name" | "not-unified" | "wrong-chain" | "memo-too-long";

/** The claim memo, exactly as the mint parses it. */
export const claimMemo = (term: ZnsTerm, name: string, address: string): string =>
  `ZNS:claim:${term}:${name}:${address}`;

/**
 * Checks a claim before it is offered. `chain` is "main" or "test". The
 * address must be a unified address of that chain: the mint registers a name
 * only to one.
 */
export function checkClaim(name: string, address: string, chain: string, term: ZnsTerm): ClaimProblem | null {
  if (!CLAIM_NAME_RE.test(name)) return "invalid-name";
  const prefix = chain === "main" ? "u1" : chain === "test" ? "utest1" : null;
  if (prefix === null) return "wrong-chain";
  if (!/^(u1|utest1)[a-z0-9]+$/.test(address)) return "not-unified";
  if (!address.startsWith(prefix)) return "wrong-chain";
  if (new TextEncoder().encode(claimMemo(term, name, address)).length > MEMO_MAX_BYTES) return "memo-too-long";
  return null;
}
