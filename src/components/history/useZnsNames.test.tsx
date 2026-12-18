import { renderHook, waitFor } from "@testing-library/react";
import { useZnsNames } from "./useZnsNames";
import { ServerChainNameEnum, ValueTransferClass, ValueTransferKindEnum, ValueTransferStatusEnum } from "../appstate";
import { ipcRenderer } from "../../electronBridge";

jest.mock("../../electronBridge");

const vt = (type: ValueTransferKindEnum, address?: string) =>
  new ValueTransferClass(type, 1, 0, ValueTransferStatusEnum.confirmed, "aa".repeat(32), 0, 1, address);

describe("useZnsNames", () => {
  beforeEach(() => (ipcRenderer.invoke as jest.Mock).mockReset());

  it("asks main only about addresses this wallet sent to, once each", async () => {
    (ipcRenderer.invoke as jest.Mock).mockResolvedValue({ utest1paid: ["amy"] });
    const transfers = [
      vt(ValueTransferKindEnum.sent, "utest1paid"),
      vt(ValueTransferKindEnum.sent, "utest1paid"),
      vt(ValueTransferKindEnum.received, "utest1mine"),
      vt(ValueTransferKindEnum.shield),
    ];
    const { result } = renderHook(() => useZnsNames(ServerChainNameEnum.testChainName, transfers));
    await waitFor(() => expect(result.current.get("utest1paid")).toEqual(["amy"]));
    expect(ipcRenderer.invoke).toHaveBeenCalledWith("zns:reverse", "test", ["utest1paid"]);
  });

  it("asks nothing without a chain or without sends", () => {
    renderHook(() => useZnsNames(undefined, [vt(ValueTransferKindEnum.sent, "utest1paid")]));
    renderHook(() => useZnsNames(ServerChainNameEnum.testChainName, [vt(ValueTransferKindEnum.received, "utest1x")]));
    expect(ipcRenderer.invoke).not.toHaveBeenCalled();
  });
});
