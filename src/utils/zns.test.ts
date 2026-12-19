import {
  isSameZnsAlias,
  isZnsAlias,
  extractZnsName,
  labelWithZnsAlias,
  znsAliasInLabel,
  resolveZnsAlias,
  reverseZnsNames,
  isZnsUnavailable,
  znsHistoryLabel,
} from "./zns";
import { ServerChainNameEnum } from "../components/appstate";

jest.mock("../electronBridge");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ipcRenderer } = require("../electronBridge");

describe("zns utility", () => {
  describe("isZnsAlias", () => {
    it.each([
      ["alice.zcash", true],
      ["bob123.zcash", true],
      ["Alice.zcash", true],
      // Edge hands out names in this form, against the same registry.
      ["alice.zec", true],
      ["bob123.zec", true],
      ["ALICE.ZEC", true],
      ["alice", false],
      ["alice.zcash.zcash", false],
      ["", false],
      ["u1qq...fff", false],
      ["alice space.zcash", false],
      ["alice@.zcash", false],
      // The list is closed on purpose: a suffix nobody issues is a mistyped
      // address, and resolving it would hand back someone else's.
      ["alice.zzzzzzzzzzz", false],
      ["alice.com", false],
      ["alice.zcash.zec", false],
    ])("isZnsAlias(%j) === %s", (input, expected) => {
      expect(isZnsAlias(input)).toBe(expected);
    });
  });

  describe("extractZnsName", () => {
    it("strips the suffix and lowercases", () => {
      expect(extractZnsName("Alice.zcash")).toBe("alice");
      expect(extractZnsName("BOB123.ZCASH")).toBe("bob123");
    });

    // Both suffixes name the same registration: the registry stores the bare
    // label and never sees either one.
    it("reaches the same name through either suffix", () => {
      expect(extractZnsName("alice.zec")).toBe("alice");
      expect(extractZnsName("Alice.ZEC")).toBe(extractZnsName("Alice.zcash"));
    });
    it("returns null for non-aliases", () => {
      expect(extractZnsName("alice")).toBeNull();
      expect(extractZnsName("")).toBeNull();
      expect(extractZnsName("u1qq...fff")).toBeNull();
    });
  });

  describe("labelWithZnsAlias", () => {
    it("puts the alias at the end of the label, in parentheses", () => {
      expect(labelWithZnsAlias("Pepe", "pepe.zec")).toBe("Pepe (pepe.zec)");
    });

    it("writes the alias in lower case, and trims both", () => {
      expect(labelWithZnsAlias(" Pepe ", " Pepe.ZEC ")).toBe("Pepe (pepe.zec)");
    });

    // The migration runs at every start until it succeeds.
    it("adds nothing when the label already ends with the alias", () => {
      expect(labelWithZnsAlias("Pepe (pepe.zec)", "pepe.zec")).toBe("Pepe (pepe.zec)");
    });
  });

  describe("znsAliasInLabel", () => {
    it("reads back the one alias a label ends with", () => {
      expect(znsAliasInLabel("Pepe (Pepe.ZEC)")).toBe("pepe.zec");
      expect(znsAliasInLabel(labelWithZnsAlias("Alice", "alice.zcash"))).toBe("alice.zcash");
    });

    it("reads nothing from two aliases, one in the middle, or none", () => {
      expect(znsAliasInLabel("Pepe (a.zec) (b.zec)")).toBeNull();
      expect(znsAliasInLabel("Pepe (a.zec) old")).toBeNull();
      expect(znsAliasInLabel("Pepe (work)")).toBeNull();
    });
  });

  describe("isSameZnsAlias", () => {
    // One registration, two ways of writing it. Filing them as separate
    // contacts would show the user two entries resolving to one address.
    it("sees through the suffix", () => {
      expect(isSameZnsAlias("pepe.zcash", "pepe.zec")).toBe(true);
    });

    it("sees through the case", () => {
      expect(isSameZnsAlias("Pepe.ZCASH", "pepe.zcash")).toBe(true);
    });

    it("keeps different names apart", () => {
      expect(isSameZnsAlias("pepe.zcash", "juan.zec")).toBe(false);
    });

    // Two addresses are not "the same name" just because neither is one.
    it("is false when either side is not an alias", () => {
      expect(isSameZnsAlias("u1qq...fff", "u1qq...fff")).toBe(false);
      expect(isSameZnsAlias("pepe.zcash", "")).toBe(false);
      expect(isSameZnsAlias("", "")).toBe(false);
    });
  });

  describe("resolveZnsAlias", () => {
    beforeEach(() => {
      ipcRenderer.invoke.mockReset();
    });

    it("returns the address when ZNS resolves the name (IPC ok)", async () => {
      ipcRenderer.invoke.mockResolvedValue({ ok: true, address: "u1qq...mainnet" });
      const result = await resolveZnsAlias("alice.zcash", ServerChainNameEnum.mainChainName);
      expect(result).toEqual({ ok: true, address: "u1qq...mainnet" });
      expect(ipcRenderer.invoke).toHaveBeenCalledWith("zns:resolve", "alice", ServerChainNameEnum.mainChainName, {
        beforePayment: false,
      });
    });

    it("passes the bare name to IPC (strips .zcash)", async () => {
      ipcRenderer.invoke.mockResolvedValue({ ok: true, address: "u1qq...xxx" });
      await resolveZnsAlias("Bob123.ZCASH", ServerChainNameEnum.testChainName);
      expect(ipcRenderer.invoke).toHaveBeenCalledWith("zns:resolve", "bob123", ServerChainNameEnum.testChainName, {
        beforePayment: false,
      });
    });

    it("returns not-found when IPC reports not-found", async () => {
      ipcRenderer.invoke.mockResolvedValue({ ok: false, reason: "not-found" });
      const result = await resolveZnsAlias("ghost.zcash", ServerChainNameEnum.mainChainName);
      expect(result).toEqual({ ok: false, reason: "not-found" });
    });

    it("returns invalid-name for disallowed characters without calling IPC", async () => {
      const result = await resolveZnsAlias("ALICE!.zcash", ServerChainNameEnum.mainChainName);
      expect(result).toEqual({ ok: false, reason: "invalid-name" });
      expect(ipcRenderer.invoke).not.toHaveBeenCalled();
    });

    it("forwards unsupported-chain from main", async () => {
      ipcRenderer.invoke.mockResolvedValue({ ok: false, reason: "unsupported-chain" });
      const result = await resolveZnsAlias("alice.zcash", "" as ServerChainNameEnum | "");
      expect(result).toEqual({ ok: false, reason: "unsupported-chain" });
    });

    it("asks main for a fresh list before a payment", async () => {
      ipcRenderer.invoke.mockResolvedValue({ ok: true, address: "u1new" });
      await resolveZnsAlias("pepe.zec", ServerChainNameEnum.mainChainName, { beforePayment: true });
      expect(ipcRenderer.invoke).toHaveBeenCalledWith("zns:resolve", "pepe", ServerChainNameEnum.mainChainName, {
        beforePayment: true,
      });
    });

    it("forwards network errors from main", async () => {
      ipcRenderer.invoke.mockResolvedValue({ ok: false, reason: "network" });
      const result = await resolveZnsAlias("alice.zcash", ServerChainNameEnum.mainChainName);
      expect(result).toEqual({ ok: false, reason: "network" });
    });

    // Main's list is the cache. A cache here would answer from an older
    // list than main holds.
    it("keeps no cache of its own: each call asks main", async () => {
      ipcRenderer.invoke.mockResolvedValue({ ok: false, reason: "not-found" });
      await resolveZnsAlias("ghost.zcash", ServerChainNameEnum.mainChainName);
      await resolveZnsAlias("ghost.zcash", ServerChainNameEnum.mainChainName);
      expect(ipcRenderer.invoke).toHaveBeenCalledTimes(2);
    });

    it.each(["loading", "mixnet-not-ready", "mixnet-off"])("forwards %s from main", async (reason) => {
      ipcRenderer.invoke.mockResolvedValue({ ok: false, reason });
      expect(await resolveZnsAlias("alice.zcash", ServerChainNameEnum.mainChainName)).toEqual({ ok: false, reason });
    });

    it("a missing answer from main is network, never not-found", async () => {
      ipcRenderer.invoke.mockResolvedValue(undefined);
      expect(await resolveZnsAlias("alice.zcash", ServerChainNameEnum.mainChainName)).toEqual({
        ok: false,
        reason: "network",
      });
    });
  });

  describe("isZnsUnavailable", () => {
    it("is true for every reason except not-found and bad input", () => {
      expect(["network", "loading", "mixnet-not-ready", "mixnet-off"].every((r) => isZnsUnavailable(r as never))).toBe(
        true,
      );
      expect(["not-found", "invalid-name", "unsupported-chain"].some((r) => isZnsUnavailable(r as never))).toBe(false);
    });
  });

  describe("reverseZnsNames", () => {
    beforeEach(() => ipcRenderer.invoke.mockReset());

    it("asks main and sends nothing for an empty list", async () => {
      expect(await reverseZnsNames(ServerChainNameEnum.testChainName, [])).toEqual({});
      expect(ipcRenderer.invoke).not.toHaveBeenCalled();
      ipcRenderer.invoke.mockResolvedValue({ utest1a: ["amy"] });
      expect(await reverseZnsNames(ServerChainNameEnum.testChainName, ["utest1a", "utest1b"])).toEqual({
        utest1a: ["amy"],
      });
      expect(ipcRenderer.invoke).toHaveBeenCalledWith("zns:reverse", "test", ["utest1a", "utest1b"]);
    });
  });

  describe("znsHistoryLabel", () => {
    it("marks the name, picks the first alphabetically and counts the rest", () => {
      expect(znsHistoryLabel(undefined)).toBeUndefined();
      expect(znsHistoryLabel([])).toBeUndefined();
      expect(znsHistoryLabel(["alice"])).toBe("ZNS: alice.zec");
      expect(znsHistoryLabel(["zed", "amy", "bob"])).toBe("ZNS: amy.zec +2");
    });
  });
});
