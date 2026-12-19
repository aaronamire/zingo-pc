import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "../../../test-utils";
import ClaimNameModal from "./ClaimNameModal";
import { SendPageStateClass, ServerChainNameEnum, ToAddrClass } from "../../appstate";

jest.mock("../../../electronBridge");

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ipcRenderer, native } = require("../../../electronBridge");

const UA = "utest1" + "q".repeat(100);
const TREASURY = "utest1treasury" + "t".repeat(60);
const testnetWallet = { id: 1, chain_name: ServerChainNameEnum.testChainName } as any;

/** The main process as the modal sees it: the local list answers, nothing else. */
function answer(resolve: (name: string, opts: { beforePayment?: boolean }) => unknown) {
  (ipcRenderer.invoke as jest.Mock).mockImplementation(async (channel: string, ...args: any[]) => {
    if (channel === "zns:treasury") return args[0] === "test" ? TREASURY : null;
    if (channel === "zns:resolve") return resolve(args[0], args[2] ?? {});
    throw new Error(`unexpected channel ${channel}`);
  });
}

const renderModal = (overrides: Record<string, unknown> = {}) => {
  const setSendTo = jest.fn();
  const closeModal = jest.fn();
  render(<ClaimNameModal address={UA} currencyName="TAZ" modalIsOpen closeModal={closeModal} />, {
    contextOverrides: { currentWallet: testnetWallet, zecPrice: 600, setSendTo, ...overrides },
  });
  return { setSendTo, closeModal };
};

const typeName = (name: string) => fireEvent.change(screen.getByLabelText("Name"), { target: { value: name } });
const reviewButton = () => screen.getByRole("button", { name: "Review in Send" });

beforeEach(() => {
  (ipcRenderer.invoke as jest.Mock).mockReset();
  native.zec_price_over_mixnet = jest.fn(async () => {
    throw new Error("refused: mixnet not ready");
  });
});

describe("ClaimNameModal", () => {
  it("a free name is priced from the mint's table and handed to Send as the claim payment", async () => {
    answer(() => ({ ok: false, reason: "not-found" }));
    const { setSendTo, closeModal } = renderModal();
    typeName("privatenamesdemo");
    expect(await screen.findByText("privatenamesdemo.zec is free.")).toBeInTheDocument();
    // $18 a year at $600 a ZEC, plus 2%: 0.03060007 TAZ.
    expect(screen.getByText("0.03060007 TAZ")).toBeInTheDocument();
    await waitFor(() => expect(reviewButton()).toBeEnabled());

    fireEvent.click(reviewButton());
    await waitFor(() => expect(setSendTo).toHaveBeenCalledTimes(1));
    const target = setSendTo.mock.calls[0][0];
    expect(target.address).toBe(TREASURY);
    expect(target.amount).toBeCloseTo(0.03060007, 8);
    expect(target.memoString).toBe(`ZNS:claim:1y:privatenamesdemo:${UA}`);
    expect(closeModal).toHaveBeenCalled();
    // Rechecked against a fresh list right before, as any payment to a name.
    const resolves = (ipcRenderer.invoke as jest.Mock).mock.calls.filter((c) => c[0] === "zns:resolve");
    expect(resolves.at(-1)[3]).toEqual({ beforePayment: true });
  });

  it("forever costs four years' worth and says forever in the memo", async () => {
    answer(() => ({ ok: false, reason: "not-found" }));
    const { setSendTo } = renderModal();
    typeName("privatenamesdemo");
    fireEvent.click(screen.getByRole("radio", { name: "Forever" }));
    await screen.findByText("privatenamesdemo.zec is free.");
    await waitFor(() => expect(reviewButton()).toBeEnabled());
    fireEvent.click(reviewButton());
    await waitFor(() => expect(setSendTo).toHaveBeenCalled());
    expect(setSendTo.mock.calls[0][0].memoString).toBe(`ZNS:claim:forever:privatenamesdemo:${UA}`);
  });

  it("a taken name can't be claimed", async () => {
    answer(() => ({ ok: true, address: "utest1someoneelse" }));
    renderModal();
    typeName("alice");
    expect(await screen.findByText("Someone already has this name.")).toBeInTheDocument();
    expect(reviewButton()).toBeDisabled();
  });

  it("a name taken in the last minute is caught by the recheck, and nothing goes to Send", async () => {
    let calls = 0;
    answer(() => (++calls === 1 ? { ok: false, reason: "not-found" } : { ok: true, address: "utest1fast" }));
    const { setSendTo } = renderModal();
    typeName("privatenamesdemo");
    await screen.findByText("privatenamesdemo.zec is free.");
    await waitFor(() => expect(reviewButton()).toBeEnabled());
    fireEvent.click(reviewButton());
    expect(await screen.findByText("Someone already has this name.")).toBeInTheDocument();
    expect(setSendTo).not.toHaveBeenCalled();
  });

  it("with no list there is no answer, never 'free'", async () => {
    answer(() => ({ ok: false, reason: "mixnet-off" }));
    renderModal();
    typeName("privatenamesdemo");
    expect(await screen.findByText("Names are unavailable while the Nym mixnet is off.")).toBeInTheDocument();
    expect(screen.queryByText(/is free/)).not.toBeInTheDocument();
    expect(reviewButton()).toBeDisabled();
  });

  it("without the ZEC price there is no amount to pay", async () => {
    answer(() => ({ ok: false, reason: "not-found" }));
    renderModal({ zecPrice: 0 });
    typeName("privatenamesdemo");
    await screen.findByText("privatenamesdemo.zec is free.");
    expect(screen.getByText(/Price unknown/)).toBeInTheDocument();
    expect(reviewButton()).toBeDisabled();
  });

  it("does not mix the claim into a payment already being written in Send", async () => {
    answer(() => ({ ok: false, reason: "not-found" }));
    const busy = new SendPageStateClass();
    const row = new ToAddrClass();
    row.to = "utest1other";
    row.amount = 1;
    busy.toaddrs = [row];
    renderModal({ sendPageState: busy });
    typeName("privatenamesdemo");
    await screen.findByText("privatenamesdemo.zec is free.");
    expect(screen.getByText("Send has a payment in progress. Send or clear it first.")).toBeInTheDocument();
    expect(reviewButton()).toBeDisabled();
  });

  it("refuses a bad name before asking anything", async () => {
    answer(() => ({ ok: false, reason: "not-found" }));
    renderModal();
    typeName("Al-ice");
    expect(await screen.findByText("Use 1 to 62 lowercase letters and digits.")).toBeInTheDocument();
    const resolves = (ipcRenderer.invoke as jest.Mock).mock.calls.filter((c) => c[0] === "zns:resolve");
    expect(resolves).toHaveLength(0);
  });

  it("on testnet, where the wallet keeps no price, asks for it over the same Nym-only call", async () => {
    native.zec_price_over_mixnet = jest.fn(async () => JSON.stringify({ current_price: 600 }));
    answer(() => ({ ok: false, reason: "not-found" }));
    renderModal({ zecPrice: 0 });
    typeName("privatenamesdemo");
    expect(await screen.findByText("0.03060007 TAZ")).toBeInTheDocument();
    expect(native.zec_price_over_mixnet).toHaveBeenCalledTimes(1);
  });

  it("with the wallet's own price it asks for none", async () => {
    native.zec_price_over_mixnet = jest.fn(async () => JSON.stringify({ current_price: 1 }));
    answer(() => ({ ok: false, reason: "not-found" }));
    renderModal({ zecPrice: 600 });
    typeName("privatenamesdemo");
    expect(await screen.findByText("0.03060007 TAZ")).toBeInTheDocument();
    expect(native.zec_price_over_mixnet).not.toHaveBeenCalled();
  });

  it("only ever asks main for the treasury constant and the local list", async () => {
    answer(() => ({ ok: false, reason: "not-found" }));
    renderModal();
    typeName("privatenamesdemo");
    await screen.findByText("privatenamesdemo.zec is free.");
    const channels = new Set((ipcRenderer.invoke as jest.Mock).mock.calls.map((c) => c[0]));
    expect([...channels].sort()).toEqual(["zns:resolve", "zns:treasury"]);
  });
});
