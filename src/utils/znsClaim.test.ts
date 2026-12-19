import {
  checkClaim,
  claimMemo,
  claimPriceUsd,
  claimPriceZats,
  zatsToZec,
  ZNS_PRICE_MARGIN,
  ZNS_TERMS,
} from "./znsClaim";

const UA_TEST = "utest1" + "q".repeat(200);
const UA_MAIN = "u1" + "q".repeat(200);

describe("claim price, as the mint computes it", () => {
  test.each([
    ["a", 12_480],
    ["ab", 2_720],
    ["abc", 920],
    ["abcd", 472],
    ["abcde", 188],
    ["abcdef", 112],
    ["abcdefg", 48],
    ["abcdefgh", 32],
    ["abcdefghi", 24],
    ["abcdefghij", 18],
    ["privatenamestest", 18],
  ])("%s costs $%d a year", (name, usd) => {
    expect(claimPriceUsd(name, "1y")).toBe(usd);
  });

  test("years multiply, forever is four years' worth", () => {
    expect(claimPriceUsd("privatenamestest", "2y")).toBe(36);
    expect(claimPriceUsd("privatenamestest", "5y")).toBe(90);
    expect(claimPriceUsd("privatenamestest", "forever")).toBe(72);
    expect(claimPriceUsd("abcde", "forever")).toBe(752);
  });

  test("zatoshis: whole zatoshis per dollar rounded up, then the margin", () => {
    // $600 a ZEC: 166,667 zatoshis a dollar (rounded up), as the mint's zats_per_usd.
    const zats = claimPriceZats(18, 600);
    expect(zats).toBe(Math.ceil(18 * 166_667 * (1 + ZNS_PRICE_MARGIN)));
    expect(zatsToZec(zats ?? 0)).toBeCloseTo(0.0306, 4);
  });

  test("our live testnet claim: 0.03 TAZ covered $18, so the mint's rate was at least $600", () => {
    // Evidence: evidence/name-moved.md. At $600 the margin brings it to 0.0306.
    expect(zatsToZec(claimPriceZats(18, 600) ?? 0)).toBeGreaterThan(0.03);
  });

  test("no price, no quote", () => {
    expect(claimPriceZats(18, 0)).toBeNull();
    expect(claimPriceZats(18, NaN)).toBeNull();
    expect(claimPriceZats(18, -5)).toBeNull();
    expect(claimPriceZats(0, 600)).toBeNull();
  });
});

describe("claim memo and checks", () => {
  test("the memo has the mint's exact shape", () => {
    expect(claimMemo("1y", "alice", UA_TEST)).toBe(`ZNS:claim:1y:alice:${UA_TEST}`);
    expect(claimMemo("forever", "alice", UA_TEST)).toBe(`ZNS:claim:forever:alice:${UA_TEST}`);
  });

  test("every offered term is one the mint parses: Ny with 1..99, or forever", () => {
    for (const term of ZNS_TERMS) expect(term).toMatch(/^(forever|[1-9][0-9]?y)$/);
  });

  test("a good claim passes on its own chain", () => {
    expect(checkClaim("alice", UA_TEST, "test", "1y")).toBeNull();
    expect(checkClaim("alice", UA_MAIN, "main", "forever")).toBeNull();
  });

  test.each([
    ["Alice", "invalid-name"],
    ["al.ice", "invalid-name"],
    ["", "invalid-name"],
    ["a".repeat(63), "invalid-name"],
    ["al-ice", "invalid-name"],
  ])("name %p is refused", (name, problem) => {
    expect(checkClaim(name, UA_TEST, "test", "1y")).toBe(problem);
  });

  test("only a unified address of the wallet's chain", () => {
    expect(checkClaim("alice", "ztestsapling1abc", "test", "1y")).toBe("not-unified");
    expect(checkClaim("alice", "tmabc", "test", "1y")).toBe("not-unified");
    expect(checkClaim("alice", UA_MAIN, "test", "1y")).toBe("wrong-chain");
    expect(checkClaim("alice", UA_TEST, "main", "1y")).toBe("wrong-chain");
    expect(checkClaim("alice", UA_TEST, "regtest", "1y")).toBe("wrong-chain");
  });

  test("a memo over 512 bytes is refused", () => {
    expect(checkClaim("a".repeat(62), "utest1" + "q".repeat(440), "test", "forever")).toBe("memo-too-long");
  });
});
