// Zcash Names Service (ZNS) — renderer-side client.
//
// The main process answers every question from the public name list it
// downloaded over the Nym mixnet (public/znsDirectory.js), so a lookup here
// is an IPC round trip into memory and sends nothing anywhere. That is also
// why there is no cache on this side: main's list is the cache, and its
// freshness rules decide when it is too old to answer from.

import { ServerChainNameEnum } from "../components/appstate";
import { ipcRenderer } from "../electronBridge";

// Names must be [a-z0-9]{1,62} per the ZNS protocol.
const ZNS_NAME_RE = /^[a-z0-9]{1,62}$/;

// The suffix is ours, not the protocol's: a registration is the bare name
// and the rules forbid a dot inside it, so the registry never sees
// ".zcash" or ".zec" and cannot tell them apart. What the suffix decides
// here is whether the user means a name at all, rather than a mistyped
// address.
//
// Which is why this list stays closed. Accepting any suffix would turn a
// fumbled address, a domain or half an email into a silent lookup of
// whoever owns its first label, and hand back a real address to send to.
// These two earn their place by being in circulation — .zcash from
// zcashnames itself, .zec from Edge, which hands out names in that form —
// so someone typing one is asking for a name. Nothing else is.
const ZNS_ALIAS_RE = /^([a-z0-9]{1,62})\.(?:zcash|zec)$/i;

export type ZnsFailure =
  | "not-found"
  | "network"
  | "unsupported-chain"
  | "invalid-name"
  | "loading"
  | "mixnet-not-ready"
  | "mixnet-off";

export type ZnsResolveResult = { ok: true; address: string } | { ok: false; reason: ZnsFailure };

/** What the user reads for each failure. */
export const ZNS_FAILURE_TEXT: Record<ZnsFailure, string> = {
  loading: "Loading names privately...",
  "mixnet-not-ready": "Names need the Nym mixnet, which is still connecting.",
  "mixnet-off": "Names are unavailable while the Nym mixnet is off.",
  network: "Could not load names right now. Try again in a moment.",
  "not-found": "No one has this name yet. Check the spelling.",
  "unsupported-chain": "Names are not available on this network.",
  "invalid-name": "That is not a valid name.",
};

/**
 * True when the answer says nothing about the name itself: the list was not
 * there to ask. Only "not-found" means the name is unregistered.
 */
export const isZnsUnavailable = (reason: ZnsFailure): boolean =>
  reason === "network" || reason === "loading" || reason === "mixnet-not-ready" || reason === "mixnet-off";

/** True if `s` looks like a ZNS alias (e.g. "alice.zcash" or "alice.zec"). */
export function isZnsAlias(s: string): boolean {
  return ZNS_ALIAS_RE.test(s.trim());
}

/** Strips the suffix; returns null if `s` is not a valid alias. */
export function extractZnsName(s: string): string | null {
  const m = s.trim().toLowerCase().match(ZNS_ALIAS_RE);
  return m ? m[1] : null;
}

/**
 * True when two strings name the same ZNS registration.
 *
 * The registry stores a bare label, so "pepe.zcash" and "pepe.zec" are one
 * name written two ways — and so are "Pepe.zcash" and "pepe.zcash". Comparing
 * the text as typed would file them as separate contacts that resolve to the
 * same address.
 */
export function isSameZnsAlias(a: string, b: string): boolean {
  const name = extractZnsName(a);
  return name !== null && name === extractZnsName(b);
}

/**
 * The label of a contact saved from a ZNS alias: the name the user gave it,
 * then the alias in parentheses, as in "Pepe (pepe.zec)".
 *
 * Written by the startup migration of contacts that stored the alias itself.
 * Contacts saved before `znsAlias` existed carry the name only here, and
 * `znsAliasInLabel` reads it back. Adding one that is already there changes
 * nothing.
 */
export function labelWithZnsAlias(label: string, alias: string): string {
  const trimmed = label.trim();
  const suffix = ` (${alias.trim().toLowerCase()})`;
  return trimmed.toLowerCase().endsWith(suffix.toLowerCase()) ? trimmed : `${trimmed}${suffix}`;
}

/**
 * The alias at the end of a label `labelWithZnsAlias` wrote, when the label
 * holds exactly one: "Pepe (pepe.zec)" gives "pepe.zec".
 */
export function znsAliasInLabel(label: string): string | null {
  const found = [...label.matchAll(/\(([a-z0-9]{1,62}\.(?:zcash|zec))\)/gi)];
  if (found.length !== 1 || !label.trim().endsWith(found[0][0])) return null;
  return found[0][1].toLowerCase();
}

/**
 * Resolve a name (or a full alias like "alice.zcash") to a UA via the
 * main-process IPC. `beforePayment` asks main for a list under a minute old,
 * refreshing it first if needed: the lookup right before a payment must see a
 * change made a minute ago.
 */
export async function resolveZnsAlias(
  aliasOrName: string,
  chain: ServerChainNameEnum | "",
  { beforePayment = false }: { beforePayment?: boolean } = {},
): Promise<ZnsResolveResult> {
  const bare = aliasOrName.includes(".") ? extractZnsName(aliasOrName) : aliasOrName.trim().toLowerCase();
  if (!bare || !ZNS_NAME_RE.test(bare)) return { ok: false, reason: "invalid-name" };
  const result: ZnsResolveResult | undefined = await ipcRenderer.invoke("zns:resolve", bare, chain, {
    beforePayment,
  });
  return result ?? { ok: false, reason: "network" };
}

/**
 * The ZNS names on each address, from main's list. Addresses with none are
 * left out. Sends nothing over any network.
 */
export async function reverseZnsNames(
  chain: ServerChainNameEnum | "",
  addresses: string[],
): Promise<Record<string, string[]>> {
  if (addresses.length === 0) return {};
  const names: Record<string, string[]> | undefined = await ipcRenderer.invoke("zns:reverse", chain, addresses);
  return names ?? {};
}

/**
 * How history shows the ZNS names on an address the user paid: marked as a
 * ZNS name, the first alphabetically, and how many more there are. Anyone can
 * register a name that points at someone else's address, so this is a hint
 * shown beside the address, never instead of it, and a saved contact label
 * always wins over it.
 */
export function znsHistoryLabel(names: string[] | undefined): string | undefined {
  if (!names || names.length === 0) return undefined;
  const [first, ...rest] = [...names].sort();
  return `ZNS: ${first}.zec${rest.length > 0 ? ` +${rest.length}` : ""}`;
}
