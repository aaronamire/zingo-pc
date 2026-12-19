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

// Asked next to every list download, also the same bytes for every user: the
// server's own report of which registry it serves and whether it is synced.
const STATUS_BODY = '{"jsonrpc":"2.0","id":1,"method":"status","params":{}}';

// Fallback when the full list is over the server's response limit (-32008).
// The pages are the same for every user too: fixed size, offsets from zero.
const LIST_PAGE_SIZE = 500;
const listPageBody = (offset) =>
  `{"jsonrpc":"2.0","id":1,"method":"list_names","params":{"limit":${LIST_PAGE_SIZE},"offset":${offset}}}`;
const MAX_PAGES = 200;
const RESPONSE_TOO_BIG = -32008;
// Not a server code: marks our own refusal of a server that says it is behind.
const NOT_SYNCED = "not-synced";

// The registry each network's servers must report serving: the viewing key and
// treasury address published in the ZNS SDK (zcashme/zns-resolver,
// sdk/rust/src/networks.rs at b5a1ccb7). A server reporting anything else is
// not serving the ZNS registry, and its list is refused.
const ZNS_NETWORKS = {
  main: {
    endpoints: ["https://main.zcashnames.com", "https://light.zcash.me/zns-mainnet"],
    prefix: "u1",
    viewingKey:
      "uview1209ld9y4fr2sel9q87kfjg7xm2sy53e3qf7dvcw3w8jwhhjpldl8z0vk0a6hveg4jk7xcn0rc9mr8yg77djfpc0uxrm5pqzt8q7ul4w0nvs3x5q9vmk9nm2crywtqaealek4mp47ur7ywu7g4g4xcdlwv6gnqzvu5panv5je2ps6rxmx4856unlt5wde8fpz8uhrqchmwhn2j252h3cyx5phad877xezerm6ex8l5kcfjw02ll7m0nspfufamh3ae9ea48395elptspnv6vvc70j2gcjrdze9syt8kpr2kc67flvg8687thdkpha7lpt9r4p9wjty90q2v2yjanqsr2zrecrqs7lfx9cpkmshf7jyh2vvwfqnyzwtpuy7p72hm2mjhperdafvm9u5rwa6s6urcy0uw30f687e3jnmas45qfqtwyz39kf6kxklfrdn7t4hkz56jegmlr8s8hwmt9wa8vz8zlmm76lrmzyj82nzpeqfu572njq",
    treasury:
      "u1f68wxdxsrswjl04kcc397a9ljedg88rl8dgazrk8l9v8jx6t3gqsktvqyvmc3ypgf4pum03q4ftvy5s0fe803nrxm8kw6dgzlvnv83nv",
  },
  test: {
    endpoints: ["https://light.zcash.me/zns-testnet"],
    prefix: "utest1",
    viewingKey:
      "uviewtest1gkq78nsemsvs4qekadrv6qlqdmvcv2cct8k3c8cwycedpk90p8rtkx24qe8q73gg2ark8crqmmaavrerf7cxu0sp50an54crmeaalfxl72aetxnr89ksad4lvxzmnkyejhhwn65euzamt9wsukgfemeayhcesreasarmq600lfeju3qenh05e5e5cz6nhhsw3cfdcd3d08d0nxswxmkkxl2fq0hzv6t5dm3ftnz4y76236a49v3us4uq2tlsewf86tjtfwm6kue348me04rm7dw6uawv8myw7t5tyx2t453clhjz5f55lvh7hnvr8g8zt8lf4sy5rzq23ntp7g5ly6kyz2nkwfek06llhjtuz2fft9rg6cuuwg4n7299vajnmq6swg3sf563r0jjzuwuvfpjhmfmydar9dcu3fkuawt6u8qu08vhg5mthrcggrjuhht6f0perh0tqmdfrtgzvhjymay7h9ymvfxgd4r56uz6zrsf5gnvw5jy",
    treasury:
      "utest1tquw9k9qlsphhf30tau2qh758vfvf7xkvjea3rlc5mj4cjscgzfzgjeafjnl7r8tvv0akq3v2ze5q0azf4lnd4vf7kusrfensdsrr7tsgruvuqk0dv0hepnrk0pzgz3fj0mxc0lr29yf65nkwvw74gzep4792rkqa769lxl0sua09s0r",
  },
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
// A server reports itself not synced for a few seconds while it takes in a new
// block (seen live: 1 status in 9). Then both requests are asked again, once,
// after this pause, rather than failing a download that a moment later is fine.
const RESYNC_PAUSE_MS = 4 * 1000;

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

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param post      (url, body, timeoutMs) => Promise<{ status, body }>. Rejects
 *                  with `error.reason` set to "mixnet-off" or "mixnet-not-ready"
 *                  when it refused to send.
 * @param now       defaults to Date.now
 * @param sleep     (ms) => Promise, defaults to a timer
 * @param networks  endpoints and address prefix per chain
 * @param onChange  (chain, state) => void, after every state change
 */
function createZnsDirectory({ post, now = Date.now, sleep = pause, networks = ZNS_NETWORKS, onChange = () => {} }) {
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
      // The list came from a server that reported the published registry and
      // was synced to this height. (Every list held has passed that check.)
      syncedHeight: e.list ? e.list.syncedHeight : null,
      server: e.list ? e.list.url : null,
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

  /**
   * The server's report of what it serves. Refuses a server that names
   * another registry, or that says it is not synced: a list from it could
   * miss a name's latest move, and the pre-payment check relies on the list.
   */
  async function checkIdentity(url, net, timeoutMs) {
    const result = rpcResult(await postOk(url, STATUS_BODY, timeoutMs));
    if (!result || result.viewing_key !== net.viewingKey || result.treasury_address !== net.treasury) {
      throw new ZnsReplyError("server does not report the published ZNS registry");
    }
    if (result.synced !== true) throw new ZnsReplyError("server reports it is not synced", NOT_SYNCED);
    return { syncedHeight: typeof result.synced_height === "number" ? result.synced_height : null };
  }

  async function downloadFrom(url, net, deadline) {
    try {
      return await downloadPairFrom(url, net, deadline);
    } catch (e) {
      if (!(e instanceof ZnsReplyError) || e.code !== NOT_SYNCED || deadline - now() <= RESYNC_PAUSE_MS) throw e;
    }
    await sleep(RESYNC_PAUSE_MS);
    return downloadPairFrom(url, net, deadline);
  }

  async function downloadPairFrom(url, net, deadline) {
    const left = () => Math.max(1, deadline - now());
    // Asked side by side, so the check costs no extra round trip. The list is
    // used only once the check has passed.
    const [identity, list] = await Promise.all([checkIdentity(url, net, left()), downloadListFrom(url, left)]);
    return { ...list, ...identity };
  }

  async function downloadListFrom(url, left) {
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
        const { records, bytes, syncedHeight } = await downloadFrom(url, net, now() + share);
        return { ...buildIndex(records, net.prefix), bytes, url, syncedHeight };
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
          syncedHeight: got.syncedHeight,
          url: got.url,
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
  STATUS_BODY,
  listPageBody,
  ZNS_NETWORKS,
  TYPING_MAX_AGE_MS,
  PAYMENT_MAX_AGE_MS,
  REVERSE_MAX_AGE_MS,
  DOWNLOAD_TIMEOUT_MS,
  MAX_RESOLVED_NAME_LEN,
};
