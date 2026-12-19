import { LANGUAGES } from "../i18n/i18n";
import { znsFailureKey } from "./zns";
import type { ZnsFailure } from "./zns";

jest.mock("../electronBridge");

const REASONS: ZnsFailure[] = [
  "loading",
  "mixnet-not-ready",
  "mixnet-off",
  "network",
  "not-found",
  "unsupported-chain",
  "invalid-name",
];

const lookUp = (table: Record<string, unknown>, key: string): unknown =>
  key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], table);

describe("name failure texts", () => {
  it.each(LANGUAGES)("Tests that %s has a text for every name failure", (language) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const table = require(`../i18n/translations/${language}.json`) as Record<string, unknown>;
    for (const reason of REASONS) {
      const text = lookUp(table, znsFailureKey(reason));
      expect(typeof text).toBe("string");
      expect((text as string).length).toBeGreaterThan(0);
    }
  });

  it("Tests that an unavailable list never reads like a missing name, in English", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const en = require("../i18n/translations/en.json") as Record<string, unknown>;
    const notFound = lookUp(en, znsFailureKey("not-found"));
    for (const reason of ["loading", "mixnet-not-ready", "mixnet-off", "network"] as ZnsFailure[]) {
      expect(lookUp(en, znsFailureKey(reason))).not.toEqual(notFound);
    }
  });
});
