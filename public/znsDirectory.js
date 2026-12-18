// Zcash Names (ZNS), answered on this machine.
//
// Asking the ZNS server "who is alice?" tells it which name this user is about
// to pay, from which IP, and when. Asking it "who owns u1…?" would hand it the
// payment history. So neither question is ever sent. Instead the whole public
// list is downloaded, with one request that is byte-for-byte the same for every
// user, and both questions are answered from it here.
//
// The download goes through `post`, which the caller injects. In the app that
// is `mixnetPost`, which only ever sends over the Nym mixnet and refuses when
// the mixnet is off or not ready. There is no other transport in this file, so
// there is no path to the normal internet to fall back to.
//
// Everything it touches arrives by injection so the whole thing can be driven
// from a test without Electron (see src/utils/znsDirectory.test.js).

// The only request body this module ever sends for a lookup. Every user sends
// exactly these bytes, so the server learns nothing from the request itself.
const RESOLVE_ALL_BODY = '{"jsonrpc":"2.0","id":1,"method":"resolve","params":{}}';

// Fallback when the full list is over the server's response limit (-32008).
// The pages are the same for every user too: fixed size, offsets from zero.
const LIST_PAGE_SIZE = 500;
const listPageBody = (offset) =>
  `{"jsonrpc":"2.0","id":1,"method":"list_names","params":{"limit":${LIST_PAGE_SIZE},"offset":${offset}}}`;
const MAX_PAGES = 200;
const RESPONSE_TOO_BIG = -32008;

const ZNS_NETWORKS = {
  main: { endpoints: ["https://main.zcashnames.com", "https://light.zcash.me/zns-mainnet"], prefix: "u1" },
  test: { endpoints: ["https://light.zcash.me/zns-testnet"], prefix: "utest1" },
};

// The shape the mint accepts (the server's own rule).
const RECORD_NAME_RE = /^[a-z0-9]{1,63}$/;
// What the app lets a user type. Kept equal to the renderer's rule.
const QUERY_NAME_RE = /^[a-z0-9]{1,62}$/;
// The server answers null for longer names asked by name. Match it.
const MAX_RESOLVED_NAME_LEN = 32;
const ADDRESS_RE = /^[a-z0-9]+$/;

// Freshness. Starting values, see CLAUDE.md section 5.3 and PROGRESS.md.
const TYPING_MAX_AGE_MS = 5 * 60 * 1000;
const PAYMENT_MAX_AGE_MS = 60 * 1000;
// History labels are display only and never decide where money goes, so a
// list a little older is acceptable there. Past this, no labels at all.
const REVERSE_MAX_AGE_MS = 15 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60 * 1000;

// Reasons the transport can give, passed through to the user unchanged.
const TRANSPORT_REASONS = new Set(["mixnet-off", "mixnet-not-ready", "network"]);

class ZnsReplyError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ZnsReplyError";
    this.code = code;
  }
}

function reasonOf(error) {
  if (error && TRANSPORT_REASONS.has(error.reason)) return error.reason;
  return "network";
}

/** Parses one JSON-RPC reply. Returns its `result`, or throws. */
function rpcResult(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ZnsReplyError("reply is not JSON");
  }
  if (!json || typeof json !== "object") throw new ZnsReplyError("reply is not an object");
  if (json.error) {
    const code = typeof json.error.code === "number" ? json.error.code : undefined;
    throw new ZnsReplyError(`server error ${code ?? "?"}: ${json.error.message ?? ""}`, code);
  }
  if (!("result" in json)) throw new ZnsReplyError("reply has no result");
  return json.result;
}

/**
 * Builds the two maps from raw records. Never throws on a bad record: it is
 * skipped and counted. Throws only when the reply as a whole is unusable.
 */
function buildIndex(records, prefix) {
  if (!Array.isArray(records)) throw new ZnsReplyError("result is not a list");
  const byName = new Map();
  const conflicted = new Set();
  let skipped = 0;
  for (const rec of records) {
    const ok =
      rec &&
      typeof rec === "object" &&
      typeof rec.name === "string" &&
      RECORD_NAME_RE.test(rec.name) &&
      typeof rec.address === "string" &&
      rec.address.startsWith(prefix) &&
      ADDRESS_RE.test(rec.address);
    if (!ok) {
      skipped += 1;
      continue;
    }
    const seen = byName.get(rec.name);
    if (seen && seen.address !== rec.address) {
      // One name, two addresses in one reply. Trust neither.
      conflicted.add(rec.name);
      continue;
    }
    byName.set(rec.name, {
      name: rec.name,
      address: rec.address,
      txid: typeof rec.txid === "string" ? rec.txid : null,
      height: typeof rec.height === "number" ? rec.height : null,
    });
  }
  for (const name of conflicted) {
    byName.delete(name);
    skipped += 1;
  }
  if (records.length > 0 && byName.size === 0) throw new ZnsReplyError("no usable record in the reply");

  const byAddress = new Map();
  for (const rec of byName.values()) {
    const names = byAddress.get(rec.address);
    if (names) names.push(rec.name);
    else byAddress.set(rec.address, [rec.name]);
  }
  for (const names of byAddress.values()) names.sort();
  return { byName, byAddress, skipped };
}

/**
 * @param post      (url, body, timeoutMs) => Promise<{ status, body }>. Rejects
 *                  with `error.reason` set to "mixnet-off" or "mixnet-not-ready"
 *                  when it refused to send.
 * @param now       defaults to Date.now
 * @param networks  endpoints and address prefix per chain
 * @param onChange  (chain, state) => void, after every state change
 */
function createZnsDirectory({ post, now = Date.now, networks = ZNS_NETWORKS, onChange = () => {} }) {
  if (typeof post !== "function") throw new Error("createZnsDirectory: post is required");
  const chains = new Map();

  const entry = (chain) => {
    let e = chains.get(chain);
    if (!e) {
      e = {
        list: null, // { byName, byAddress, fetchedAt, bytes, count, skipped }
        inFlight: null,
        phase: "idle", // idle | loading | ready | error
        error: null, // a reason string
        errorDetail: null, // the transport's own message, for diagnosis. Never holds a name.
        lastErrorAt: null,
        generation: 0, // bumped by clear(), so a download started before it is dropped
      };
      chains.set(chain, e);
    }
    return e;
  };

  const ageOf = (e) => (e.list ? now() - e.list.fetchedAt : Infinity);

  const state = (chain) => {
    const e = entry(chain);
    return {
      phase: e.phase,
      count: e.list ? e.list.count : 0,
      skipped: e.list ? e.list.skipped : 0,
      fetchedAt: e.list ? e.list.fetchedAt : null,
      bytes: e.list ? e.list.bytes : 0,
      error: e.error,
      errorDetail: e.errorDetail,
    };
  };

  const notify = (chain) => {
    try {
      onChange(chain, state(chain));
    } catch {
      /* a listener must not break the directory */
    }
  };

  async function postOk(url, body, timeoutMs) {
    const reply = await post(url, body, timeoutMs);
    if (!reply || typeof reply.body !== "string") throw new ZnsReplyError("empty reply");
    if (reply.status !== 200) {
      // A JSON-RPC error may come with a non-200 status. Prefer its code.
      try {
        rpcResult(reply.body);
      } catch (e) {
        if (e instanceof ZnsReplyError && e.code !== undefined) throw e;
      }
      throw new ZnsReplyError(`HTTP ${reply.status}`);
    }
    return reply.body;
  }

  async function downloadFrom(url, deadline) {
    const left = () => Math.max(1, deadline - now());
    const text = await postOk(url, RESOLVE_ALL_BODY, left());
    try {
      return { records: rpcResult(text), bytes: text.length };
    } catch (e) {
      if (!(e instanceof ZnsReplyError) || e.code !== RESPONSE_TOO_BIG) throw e;
    }
    // Too big for one reply: page through list_names.
    const records = [];
    let bytes = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const pageText = await postOk(url, listPageBody(page * LIST_PAGE_SIZE), left());
      bytes += pageText.length;
      const result = rpcResult(pageText);
      if (!result || !Array.isArray(result.items)) throw new ZnsReplyError("list_names page has no items");
      records.push(...result.items);
      if (result.items.length < LIST_PAGE_SIZE || records.length >= result.total) {
        return { records, bytes };
      }
    }
    throw new ZnsReplyError("list_names did not end");
  }

  async function download(chain, timeoutMs) {
    const net = networks[chain];
    const deadline = now() + timeoutMs;
    let lastError = null;
    for (const [i, url] of net.endpoints.entries()) {
      if (now() >= deadline) break;
      // Each endpoint left gets an equal share of the time left, so a slow
      // first endpoint cannot use it all and leave the next one untried.
      const share = (deadline - now()) / (net.endpoints.length - i);
      try {
        const { records, bytes } = await downloadFrom(url, now() + share);
        return { ...buildIndex(records, net.prefix), bytes, url };
      } catch (e) {
        lastError = e;
        // A refusal by the transport is the same for every endpoint.
        if (e && (e.reason === "mixnet-off" || e.reason === "mixnet-not-ready")) break;
      }
    }
    throw lastError ?? new ZnsReplyError("no endpoint");
  }

  /**
   * Downloads the list unless the one held is younger than `maxAgeMs`. One
   * download at a time per chain: a second caller shares the first one.
   * Resolves to the state, never rejects.
   */
  function refresh(chain, { maxAgeMs = 0, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
    if (!networks[chain]) return Promise.resolve(state(chain));
    const e = entry(chain);
    if (ageOf(e) < maxAgeMs) return Promise.resolve(state(chain));
    if (e.inFlight) return e.inFlight;

    e.phase = "loading";
    notify(chain);
    const generation = e.generation;
    e.inFlight = (async () => {
      try {
        const got = await download(chain, timeoutMs);
        if (generation !== e.generation) return state(chain);
        // Built completely above, swapped in here in one step.
        e.list = {
          byName: got.byName,
          byAddress: got.byAddress,
          fetchedAt: now(),
          bytes: got.bytes,
          count: got.byName.size,
          skipped: got.skipped,
        };
        e.phase = "ready";
        e.error = null;
        e.errorDetail = null;
      } catch (err) {
        if (generation !== e.generation) return state(chain);
        // The old list stays. Whether it may still be used is decided by its
        // age at the time of each question, not here.
        e.phase = "error";
        e.error = reasonOf(err);
        e.errorDetail = err && err.message ? String(err.message).slice(0, 500) : String(err);
        e.lastErrorAt = now();
      } finally {
        if (generation === e.generation) e.inFlight = null;
      }
      notify(chain);
      return state(chain);
    })();
    return e.inFlight;
  }

  /** Why there is no usable list right now. */
  const unavailable = (e) => {
    if (e.inFlight) return "loading";
    return e.error ?? "loading";
  };

  /**
   * Answers from the list held now, if it is younger than `maxAgeMs`. Never
   * touches the network. "not-found" only ever means the list was there and
   * the name was not in it.
   */
  function resolve(chain, name, { maxAgeMs = TYPING_MAX_AGE_MS } = {}) {
    if (typeof name !== "string" || !QUERY_NAME_RE.test(name)) return { ok: false, reason: "invalid-name" };
    if (!networks[chain]) return { ok: false, reason: "unsupported-chain" };
    const e = entry(chain);
    if (!e.list || ageOf(e) >= maxAgeMs) return { ok: false, reason: unavailable(e) };
    if (name.length > MAX_RESOLVED_NAME_LEN) return { ok: false, reason: "not-found" };
    const rec = e.list.byName.get(name);
    if (!rec) return { ok: false, reason: "not-found" };
    return { ok: true, address: rec.address };
  }

  /** Refreshes if needed, then resolves. The only async question. */
  async function lookup(chain, name, { maxAgeMs = TYPING_MAX_AGE_MS, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
    const first = resolve(chain, name, { maxAgeMs });
    if (
      first.ok ||
      first.reason === "not-found" ||
      first.reason === "invalid-name" ||
      first.reason === "unsupported-chain"
    ) {
      return first;
    }
    await refresh(chain, { maxAgeMs, timeoutMs });
    return resolve(chain, name, { maxAgeMs });
  }

  /**
   * The names on each of `addresses`, from the list held now. Addresses with
   * no name are left out. Never touches the network, and answers nothing from
   * a list older than REVERSE_MAX_AGE_MS.
   */
  function reverse(chain, addresses) {
    const out = {};
    const e = chains.get(chain);
    if (!e || !e.list || ageOf(e) >= REVERSE_MAX_AGE_MS || !Array.isArray(addresses)) return out;
    for (const a of addresses) {
      if (typeof a !== "string") continue;
      const names = e.list.byAddress.get(a);
      if (names) out[a] = names.slice();
    }
    return out;
  }

  /** Drops every list, e.g. when the wallet is closed. */
  function clear() {
    for (const [chain, e] of chains) {
      e.generation += 1;
      e.inFlight = null;
      e.list = null;
      e.phase = "idle";
      e.error = null;
      notify(chain);
    }
  }

  return { refresh, resolve, lookup, reverse, state, clear };
}

module.exports = {
  createZnsDirectory,
  RESOLVE_ALL_BODY,
  listPageBody,
  ZNS_NETWORKS,
  TYPING_MAX_AGE_MS,
  PAYMENT_MAX_AGE_MS,
  REVERSE_MAX_AGE_MS,
  DOWNLOAD_TIMEOUT_MS,
  MAX_RESOLVED_NAME_LEN,
};
