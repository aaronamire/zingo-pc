import { useEffect, useMemo, useState } from "react";
import { ServerChainNameEnum, ValueTransferClass, ValueTransferKindEnum } from "../appstate";
import { reverseZnsNames } from "../../utils/zns";

/** How often the names are read again from main's list while History is open. */
const ZNS_NAMES_REREAD_MS = 30_000;

/**
 * The ZNS names on the addresses this wallet sent to, read from the list main
 * already holds. Nothing is asked of any server: main answers from memory,
 * and has no names at all while its list is missing or too old.
 *
 * Only sends: a shielded payment does not say who sent it, so a received one
 * has no address to name.
 */
export function useZnsNames(
  chain: ServerChainNameEnum | "" | undefined,
  transfers: ValueTransferClass[],
): Map<string, string[]> {
  const addresses = useMemo(() => {
    const sent = transfers
      .filter((vt) => vt.type === ValueTransferKindEnum.sent && !!vt.address)
      .map((vt) => vt.address as string);
    return [...new Set(sent)].sort();
  }, [transfers]);
  // A stable key, so a new array with the same addresses does not re-read.
  const key = addresses.join(",");

  const [names, setNames] = useState<Map<string, string[]>>(new Map());
  useEffect(() => {
    if (!chain || addresses.length === 0) {
      setNames(new Map());
      return;
    }
    let cancelled = false;
    const read = async () => {
      try {
        const found = await reverseZnsNames(chain, addresses);
        if (!cancelled) setNames(new Map(Object.entries(found)));
      } catch {
        if (!cancelled) setNames(new Map());
      }
    };
    read();
    const id = setInterval(read, ZNS_NAMES_REREAD_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, key]);
  return names;
}
