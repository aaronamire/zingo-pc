// The main-process name directory. It never runs in the renderer, so this
// reaches into public/ directly and drives it with an injected transport and
// clock, like serverRegistry.test.js.
/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("fs");
const path = require("path");
const {
  createZnsDirectory,
  RESOLVE_ALL_BODY,
  STATUS_BODY,
  listPageBody,
  ZNS_NETWORKS,
  PAYMENT_MAX_AGE_MS,
  TYPING_MAX_AGE_MS,
  REVERSE_MAX_AGE_MS,
} = require("../../public/znsDirectory");

// A real reply from https://light.zcash.me/zns-testnet, 18 Dec 2026.
const TESTNET_REPLY = fs.readFileSync(path.join(__dirname, "fixtures/zns-testnet-resolve-all.json"), "utf8");
const TESTNET = JSON.parse(TESTNET_REPLY).result;

const rec = (name, address, extra = {}) => ({
  name,
  address,
  txid: "00".repeat(32),
  height: 1,
  last_action: "claim",
  expires_at: "none",
  ...extra,
});
const reply = (result) => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) });
const rpcError = (code, message = "err") => ({
  status: 200,
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message } }),
});
const refusal = (reason) => Object.assign(new Error(reason), { reason });

const networkOf = (url) => Object.values(ZNS_NETWORKS).find((n) => n.endpoints.includes(url));
// What an honest, synced server reports for `status`.
const honestStatus = (url, overrides = {}) =>
  reply({
    synced_height: 4_761_566,
    synced: true,
    viewing_key: networkOf(url).viewingKey,
    treasury_address: networkOf(url).treasury,
    ...overrides,
  });

// `post` answers the list requests from `replies`; the identity check
// (STATUS_BODY) is answered by `status` and recorded apart in `statusCalls`,
// so the list assertions below count list requests only.
function setup({ replies, clock = { t: 1_000_000 }, status = honestStatus } = {}) {
  const calls = [];
  const statusCalls = [];
  const queue = [...(replies ?? [])];
  const post = jest.fn(async (url, body, timeoutMs) => {
    calls.push({ url, body, timeoutMs });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (typeof next === "function") return next(url, body);
    if (next instanceof Error) throw next;
    return next;
  });
  const transport = async (url, body, timeoutMs) => {
    if (body !== STATUS_BODY) return post(url, body, timeoutMs);
    statusCalls.push({ url, body, timeoutMs });
    const answer = status(url);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const sleep = async (ms) => {
    clock.t += ms;
  };
  const dir = createZnsDirectory({ post: transport, now: () => clock.t, sleep });
  return { dir, post, calls, statusCalls, clock };
}

const U_A = "utest1aaaa";
const U_B = "utest1bbbb";

describe("parsing a real reply", () => {
  test("every testnet name resolves to its address", async () => {
    const { dir } = setup({ replies: [{ status: 200, body: TESTNET_REPLY }] });
    await dir.refresh("test");
    expect(dir.state("test")).toMatchObject({ phase: "ready", count: TESTNET.length, skipped: 0 });
    for (const r of TESTNET.filter((r) => r.name.length <= 32)) {
      expect(dir.resolve("test", r.name)).toEqual({ ok: true, address: r.address });
    }
  });

  test("a name over 32 characters is not found, as the server answers", async () => {
    const { dir } = setup({ replies: [{ status: 200, body: TESTNET_REPLY }] });
    await dir.refresh("test");
    const long = TESTNET.find((r) => r.name.length > 32);
    expect(long).toBeDefined();
    expect(dir.resolve("test", long.name)).toEqual({ ok: false, reason: "not-found" });
  });

  test("32 characters resolves, 33 does not, 63 is invalid input", async () => {
    const n32 = "a".repeat(32);
    const n33 = "b".repeat(33);
    const { dir } = setup({ replies: [reply([rec(n32, U_A), rec(n33, U_B), rec("c".repeat(63), U_B)])] });
    await dir.refresh("test");
    expect(dir.resolve("test", n32)).toEqual({ ok: true, address: U_A });
    expect(dir.resolve("test", n33)).toEqual({ ok: false, reason: "not-found" });
    expect(dir.resolve("test", "c".repeat(63))).toEqual({ ok: false, reason: "invalid-name" });
  });

  test("input must already be lower case: upper case is invalid, not silently folded", async () => {
    const { dir } = setup({ replies: [reply([rec("alice", U_A)])] });
    await dir.refresh("test");
    expect(dir.resolve("test", "Alice")).toEqual({ ok: false, reason: "invalid-name" });
    expect(dir.resolve("test", "alice")).toEqual({ ok: true, address: U_A });
  });

  test("bad records are skipped and counted, good ones kept", async () => {
    const { dir } = setup({
      replies: [
        reply([
          rec("good", U_A),
          rec("Bad", U_A),
          rec("wrongnet", "u1mainnetaddr"),
          rec("noaddr", null),
          null,
          rec("evil", "utest1abc\n"),
        ]),
      ],
    });
    await dir.refresh("test");
    expect(dir.state("test")).toMatchObject({ count: 1, skipped: 5 });
    expect(dir.resolve("test", "good").ok).toBe(true);
    expect(dir.resolve("test", "wrongnet")).toEqual({ ok: false, reason: "not-found" });
  });

  test("a name listed twice with two addresses is trusted with neither", async () => {
    const { dir } = setup({ replies: [reply([rec("twice", U_A), rec("twice", U_B), rec("other", U_A)])] });
    await dir.refresh("test");
    expect(dir.resolve("test", "twice")).toEqual({ ok: false, reason: "not-found" });
    expect(dir.reverse("test", [U_A])).toEqual({ [U_A]: ["other"] });
  });

  test("an empty list is a valid list: every name is not found", async () => {
    const { dir } = setup({ replies: [reply([])] });
    await dir.refresh("test");
    expect(dir.resolve("test", "alice")).toEqual({ ok: false, reason: "not-found" });
  });
});

describe("reverse", () => {
  test("several names on one address come back sorted", async () => {
    const { dir } = setup({ replies: [reply([rec("zed", U_A), rec("amy", U_A), rec("bob", U_B)])] });
    await dir.refresh("test");
    expect(dir.reverse("test", [U_A, U_B, "utest1none"])).toEqual({ [U_A]: ["amy", "zed"], [U_B]: ["bob"] });
  });

  test("the real testnet reply has one address with two names", async () => {
    const { dir } = setup({ replies: [{ status: 200, body: TESTNET_REPLY }] });
    await dir.refresh("test");
    const shared = TESTNET.find((r) => r.name === "almatymeetup").address;
    expect(dir.reverse("test", [shared])).toEqual({ [shared]: ["almatymeetup", "almatyvoter"] });
  });

  test("answers nothing without a list, or from one too old", async () => {
    const { dir, clock } = setup({ replies: [reply([rec("amy", U_A)])] });
    expect(dir.reverse("test", [U_A])).toEqual({});
    await dir.refresh("test");
    clock.t += REVERSE_MAX_AGE_MS;
    expect(dir.reverse("test", [U_A])).toEqual({});
  });
});

describe("failures never replace a good list and never read as not-found", () => {
  test("a malformed reply keeps the old list", async () => {
    const { dir } = setup({
      replies: [reply([rec("alice", U_A)]), { status: 200, body: "<html>oops</html>" }],
    });
    await dir.refresh("test");
    await dir.refresh("test");
    expect(dir.state("test")).toMatchObject({ phase: "error", error: "network", count: 1 });
    expect(dir.resolve("test", "alice")).toEqual({ ok: true, address: U_A });
  });

  test.each([
    ["result is not a list", reply({ not: "a list" })],
    ["all records bad", reply([rec("X", "nope")])],
    ["JSON-RPC error", rpcError(-32603)],
    ["HTTP 502", { status: 502, body: "bad gateway" }],
  ])("%s keeps the old list", async (_why, bad) => {
    const { dir } = setup({ replies: [reply([rec("alice", U_A)]), bad] });
    await dir.refresh("test");
    await dir.refresh("test");
    expect(dir.resolve("test", "alice")).toEqual({ ok: true, address: U_A });
  });

  test.each(["mixnet-off", "mixnet-not-ready", "network"])(
    "with no list, a %s refusal is reported as such, never not-found",
    async (reason) => {
      const { dir } = setup({ replies: [refusal(reason)] });
      expect(await dir.lookup("test", "alice")).toEqual({ ok: false, reason });
    },
  );

  test("an unknown transport error is reported as network", async () => {
    const { dir } = setup({ replies: [new Error("boom")] });
    expect(await dir.lookup("test", "alice")).toEqual({ ok: false, reason: "network" });
  });

  test("before anything was downloaded the answer is loading", () => {
    const { dir } = setup({ replies: [reply([])] });
    expect(dir.resolve("test", "alice")).toEqual({ ok: false, reason: "loading" });
  });

  test("while a download runs the answer is loading", async () => {
    let release;
    const { dir } = setup({ replies: [() => new Promise((r) => (release = r))] });
    const pending = dir.refresh("test");
    expect(dir.resolve("test", "alice")).toEqual({ ok: false, reason: "loading" });
    release(reply([rec("alice", U_A)]));
    await pending;
    expect(dir.resolve("test", "alice").ok).toBe(true);
  });
});

describe("freshness", () => {
  test("typing uses a list under 5 minutes old without going out", async () => {
    const { dir, post, clock } = setup({ replies: [reply([rec("alice", U_A)])] });
    await dir.refresh("test");
    clock.t += TYPING_MAX_AGE_MS - 1;
    expect(await dir.lookup("test", "alice")).toEqual({ ok: true, address: U_A });
    expect(post).toHaveBeenCalledTimes(1);
  });

  test("an old list expires: past its age and with the refresh failing, it is unavailable", async () => {
    const { dir, clock } = setup({ replies: [reply([rec("alice", U_A)]), refusal("mixnet-not-ready")] });
    await dir.refresh("test");
    clock.t += TYPING_MAX_AGE_MS;
    expect(await dir.lookup("test", "alice")).toEqual({ ok: false, reason: "mixnet-not-ready" });
  });

  test("before a payment the list must be under 60 s old, else it is refreshed", async () => {
    const { dir, post, clock } = setup({ replies: [reply([rec("alice", U_A)]), reply([rec("alice", U_B)])] });
    await dir.refresh("test");
    clock.t += PAYMENT_MAX_AGE_MS;
    expect(await dir.lookup("test", "alice", { maxAgeMs: PAYMENT_MAX_AGE_MS })).toEqual({ ok: true, address: U_B });
    expect(post).toHaveBeenCalledTimes(2);
  });

  test("a name that moved is seen after the refresh", async () => {
    const { dir } = setup({ replies: [reply([rec("alice", U_A)]), reply([rec("alice", U_B)])] });
    await dir.refresh("test");
    await dir.refresh("test");
    expect(dir.resolve("test", "alice")).toEqual({ ok: true, address: U_B });
  });

  test("a name that is gone is not found after the refresh", async () => {
    const { dir } = setup({ replies: [reply([rec("alice", U_A)]), reply([rec("bob", U_B)])] });
    await dir.refresh("test");
    await dir.refresh("test");
    expect(dir.resolve("test", "alice")).toEqual({ ok: false, reason: "not-found" });
  });
});

describe("one download at a time, chains kept apart", () => {
  test("concurrent refreshes share one request", async () => {
    let release;
    const { dir, post } = setup({ replies: [() => new Promise((r) => (release = r))] });
    const a = dir.refresh("test");
    const b = dir.refresh("test");
    const c = dir.lookup("test", "alice");
    expect(post).toHaveBeenCalledTimes(1);
    release(reply([rec("alice", U_A)]));
    await Promise.all([a, b]);
    expect(await c).toEqual({ ok: true, address: U_A });
    expect(post).toHaveBeenCalledTimes(1);
  });

  test("mainnet and testnet use their own endpoints and never mix", async () => {
    const { dir, calls } = setup({
      replies: [
        (url) => (url.includes("testnet") ? reply([rec("alice", U_A)]) : reply([rec("bob", "u1mainnetaddress")])),
      ],
    });
    await dir.refresh("test");
    await dir.refresh("main");
    expect(calls.map((c) => c.url)).toEqual([ZNS_NETWORKS.test.endpoints[0], ZNS_NETWORKS.main.endpoints[0]]);
    expect(dir.resolve("test", "bob")).toEqual({ ok: false, reason: "not-found" });
    expect(dir.resolve("main", "alice")).toEqual({ ok: false, reason: "not-found" });
    expect(dir.resolve("main", "bob")).toEqual({ ok: true, address: "u1mainnetaddress" });
  });

  test("a testnet address in a mainnet reply is rejected", async () => {
    const { dir } = setup({ replies: [reply([rec("alice", U_A), rec("bob", "u1real")])] });
    await dir.refresh("main");
    expect(dir.resolve("main", "alice")).toEqual({ ok: false, reason: "not-found" });
  });

  test("mainnet falls over to its second endpoint", async () => {
    const { dir, calls } = setup({
      replies: [new Error("down"), reply([rec("bob", "u1real")])],
    });
    await dir.refresh("main");
    expect(calls.map((c) => c.url)).toEqual(ZNS_NETWORKS.main.endpoints);
    expect(dir.resolve("main", "bob").ok).toBe(true);
  });

  test("a slow first endpoint leaves the second one its share of the time", async () => {
    const clock = { t: 1_000_000 };
    const timesOut = () => {
      clock.t += 15_000;
      throw new Error("timed out");
    };
    const { dir, calls } = setup({ clock, replies: [timesOut, reply([rec("bob", "u1real")])] });
    await dir.refresh("main", { timeoutMs: 30_000 });
    expect(calls.map((c) => c.timeoutMs)).toEqual([15_000, 15_000]);
    expect(dir.resolve("main", "bob").ok).toBe(true);
  });

  test("time a fast failure did not use passes on to the next endpoint", async () => {
    const { dir, calls } = setup({ replies: [new Error("refused at once"), reply([rec("bob", "u1real")])] });
    await dir.refresh("main", { timeoutMs: 30_000 });
    expect(calls.map((c) => c.timeoutMs)).toEqual([15_000, 30_000]);
  });

  test("a single endpoint gets the whole time", async () => {
    const { dir, calls } = setup({ replies: [reply([rec("alice", U_A)])] });
    await dir.refresh("test", { timeoutMs: 30_000 });
    expect(calls.map((c) => c.timeoutMs)).toEqual([30_000]);
  });

  test("a mixnet refusal is not retried on the second endpoint", async () => {
    const { dir, post } = setup({ replies: [refusal("mixnet-off")] });
    await dir.refresh("main");
    expect(post).toHaveBeenCalledTimes(1);
  });

  describe("server identity", () => {
    test("a list is used only from a server reporting the published registry, synced", async () => {
      const { dir, statusCalls } = setup({ replies: [reply([rec("alice", U_A)])] });
      await dir.refresh("test");
      expect(dir.resolve("test", "alice")).toEqual({ ok: true, address: U_A });
      expect(statusCalls.map((c) => c.url)).toEqual(ZNS_NETWORKS.test.endpoints);
      expect(dir.state("test").syncedHeight).toBe(4_761_566);
    });

    test.each([
      ["another viewing key", { viewing_key: "uviewtest1somebodyelse" }],
      ["another treasury", { treasury_address: "utest1somebodyelse" }],
      ["no viewing key", { viewing_key: undefined }],
      ["not synced", { synced: false }],
    ])("a server reporting %s is refused, and its list is not used", async (_what, overrides) => {
      const { dir } = setup({
        replies: [reply([rec("alice", U_A)])],
        status: (url) => honestStatus(url, overrides),
      });
      const state = await dir.refresh("test");
      expect(state.phase).toBe("error");
      expect(state.error).toBe("network");
      // Unavailable, never "not-found": the pre-payment check must not block on it.
      expect(dir.resolve("test", "alice")).toEqual({ ok: false, reason: "network" });
    });

    test("a server not synced for a moment is asked again, both requests, and then used", async () => {
      let statusAsked = 0;
      const { dir, calls, statusCalls } = setup({
        replies: [reply([rec("alice", U_A)]), reply([rec("alice", U_B)])],
        status: (url) => honestStatus(url, ++statusAsked === 1 ? { synced: false } : {}),
      });
      const state = await dir.refresh("test");
      expect(state.phase).toBe("ready");
      expect(statusCalls).toHaveLength(2);
      // The list fetched while the server was behind is not the one used.
      expect(calls).toHaveLength(2);
      expect(dir.resolve("test", "alice")).toEqual({ ok: true, address: U_B });
    });

    test("a server that stays behind is refused after one more try", async () => {
      const { dir, statusCalls } = setup({
        replies: [reply([rec("alice", U_A)])],
        status: (url) => honestStatus(url, { synced: false }),
      });
      expect((await dir.refresh("test")).phase).toBe("error");
      expect(statusCalls).toHaveLength(2);
    });

    test("no time left for the pause: no second try", async () => {
      const { dir, statusCalls } = setup({
        replies: [reply([rec("alice", U_A)])],
        status: (url) => honestStatus(url, { synced: false }),
      });
      expect((await dir.refresh("test", { timeoutMs: 3_000 })).phase).toBe("error");
      expect(statusCalls).toHaveLength(1);
    });

    test("a refused identity keeps the list held before", async () => {
      let honest = true;
      const clock = { t: 0 };
      const { dir } = setup({
        clock,
        replies: [reply([rec("alice", U_A)]), reply([rec("alice", U_B)])],
        status: (url) => honestStatus(url, honest ? {} : { viewing_key: "uviewtest1forged" }),
      });
      await dir.refresh("test");
      honest = false;
      clock.t += 1000;
      await dir.refresh("test");
      expect(dir.resolve("test", "alice")).toEqual({ ok: true, address: U_A });
    });

    test("mainnet moves on to its second server when the first one's identity is wrong", async () => {
      const { dir } = setup({
        replies: [reply([rec("bob", "u1real")])],
        status: (url) =>
          honestStatus(url, url === ZNS_NETWORKS.main.endpoints[0] ? { treasury_address: "u1forged" } : {}),
      });
      await dir.refresh("main");
      expect(dir.resolve("main", "bob").ok).toBe(true);
      expect(dir.state("main").server).toBe(ZNS_NETWORKS.main.endpoints[1]);
    });

    test("a failed identity request fails the download", async () => {
      const { dir } = setup({ replies: [reply([rec("alice", U_A)])], status: () => new Error("timed out") });
      expect((await dir.refresh("test")).phase).toBe("error");
      expect(dir.resolve("test", "alice")).toEqual({ ok: false, reason: "network" });
    });
  });

  test("unknown chains are unsupported and never sent", async () => {
    const { dir, post } = setup({ replies: [reply([])] });
    expect(await dir.lookup("regtest", "alice")).toEqual({ ok: false, reason: "unsupported-chain" });
    expect(post).not.toHaveBeenCalled();
  });

  test("clear drops the lists and a download started before it", async () => {
    let release;
    const { dir } = setup({ replies: [reply([rec("alice", U_A)]), () => new Promise((r) => (release = r))] });
    await dir.refresh("test");
    dir.refresh("test", { maxAgeMs: 0 });
    dir.clear();
    release(reply([rec("alice", U_B)]));
    await new Promise((r) => setTimeout(r, 0));
    expect(dir.resolve("test", "alice")).toEqual({ ok: false, reason: "loading" });
  });
});

describe("paging when the full list is too big", () => {
  test("-32008 pages through list_names with fixed bodies", async () => {
    const page0 = Array.from({ length: 500 }, (_, i) => rec(`n${i}`, U_A));
    const page1 = [rec("last", U_B)];
    const { dir, calls } = setup({
      replies: [
        (_url, body) => {
          if (body === RESOLVE_ALL_BODY) return rpcError(-32008, "Response is too big");
          const { offset } = JSON.parse(body).params;
          const items = offset === 0 ? page0 : page1;
          return reply({ items, total: 501, limit: 500, offset });
        },
      ],
    });
    await dir.refresh("test");
    expect(calls.map((c) => c.body)).toEqual([RESOLVE_ALL_BODY, listPageBody(0), listPageBody(500)]);
    expect(dir.state("test").count).toBe(501);
    expect(dir.resolve("test", "last")).toEqual({ ok: true, address: U_B });
  });
});

describe("privacy", () => {
  // The most important test here. Whatever is asked, the only bytes that
  // leave are the one fixed request every user sends.
  test("resolving and reversing many names sends only the fixed body", async () => {
    const clock = { t: 0 };
    const { dir, calls, statusCalls } = setup({ replies: [{ status: 200, body: TESTNET_REPLY }], clock });
    const names = [...TESTNET.map((r) => r.name), "alice", "nobody", "zzz", "a".repeat(32)];
    for (const name of names) {
      await dir.lookup("test", name);
      await dir.lookup("test", name, { maxAgeMs: PAYMENT_MAX_AGE_MS });
      dir.reverse("test", [TESTNET[0].address, U_A]);
      clock.t += 61_000; // forces refreshes along the way
    }
    expect(calls.length).toBeGreaterThan(5);
    for (const c of calls) {
      expect(c.body).toBe('{"jsonrpc":"2.0","id":1,"method":"resolve","params":{}}');
      expect(ZNS_NETWORKS.test.endpoints).toContain(c.url);
      for (const name of names) expect(c.url + c.body).not.toContain(name);
    }
    // The identity check is the other fixed request, once per download.
    expect(statusCalls.length).toBe(calls.length);
    for (const c of statusCalls) {
      expect(c.body).toBe('{"jsonrpc":"2.0","id":1,"method":"status","params":{}}');
      for (const name of names) expect(c.url + c.body).not.toContain(name);
    }
  });

  test("the module itself makes no request of its own", async () => {
    const realFetch = global.fetch;
    global.fetch = jest.fn(() => {
      throw new Error("clearnet fetch must never be called");
    });
    try {
      const { dir } = setup({ replies: [refusal("mixnet-off")] });
      expect(await dir.lookup("test", "alice")).toEqual({ ok: false, reason: "mixnet-off" });
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
    }
  });
});

describe("no clearnet path to ZNS", () => {
  const ROOT = path.join(__dirname, "../..");
  const sources = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return d.name === "node_modules" ? [] : sources(p);
      return /\.(js|jsx|ts|tsx)$/.test(d.name) ? [p] : [];
    });

  // zcashname-sdk's ZNS class fetches the list over the normal internet as
  // soon as it is constructed, then every 30 s, with no way to plug in
  // another transport. Nothing may load it.
  test("no file in public/ or src/ loads zcashname-sdk", () => {
    const offenders = [...sources(path.join(ROOT, "public")), ...sources(path.join(ROOT, "src"))].filter((f) =>
      /(require\(|from |import\()\s*["']zcashname-sdk["']/.test(fs.readFileSync(f, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  test("main reaches ZNS only through mixnetPost", () => {
    const main = fs.readFileSync(path.join(ROOT, "public/electron.js"), "utf8");
    expect(main).toMatch(/createZnsDirectory\(\{\s*post: mixnetPost/);
    for (const host of ZNS_NETWORKS.main.endpoints.concat(ZNS_NETWORKS.test.endpoints)) {
      expect(main).not.toContain(host);
    }
  });

  test("the renderer cannot call the native POST", () => {
    const preload = fs.readFileSync(path.join(ROOT, "public/preload.js"), "utf8");
    expect(preload).not.toContain("mixnet_post_json");
  });
});
