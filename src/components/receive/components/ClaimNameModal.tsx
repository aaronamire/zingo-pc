import React, { useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";

import styles from "../Receive.module.css";
import routes from "../../../constants/routes.json";
import { ContextApp } from "../../../context/ContextAppState";
import { ipcRenderer, native } from "../../../electronBridge";
import { useI18n } from "../../../i18n/i18n";
import { ZcashURITarget } from "../../../utils/uris";
import { ServerChainNameEnum, ToAddrClass } from "../../appstate";
import { resolveZnsAlias, znsFailureKey } from "../../../utils/zns";
import {
  checkClaim,
  claimMemo,
  claimPriceUsd,
  claimPriceZats,
  zatsToZec,
  ZNS_PRICE_MARGIN,
  ZNS_REFUND_FEE_ZEC,
  ZNS_TERMS,
  ZnsTerm,
} from "../../../utils/znsClaim";
import { Modal } from "../../ui/Modal";
import Button from "../../ui/Button";
import TextField from "../../ui/TextField";

type ClaimNameModalProps = {
  /** The wallet's own unified address the name will point at. */
  address: string;
  currencyName: string;
  modalIsOpen: boolean;
  closeModal: () => void;
};

/** What the local list says about the typed name. */
type Availability =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "free" }
  | { kind: "taken"; mine: boolean }
  | { kind: "unknown"; reasonKey: string };

/**
 * Claims a Zcash Name for one of this wallet's addresses. Whether the name is
 * free is answered from the list already downloaded over Nym, and the price
 * from the mint's table and the ZEC price the wallet already has, so typing
 * here sends nothing. The claim is then handed to Send as an ordinary payment
 * to the ZNS treasury with the claim memo, to review and send like any other.
 */
const ClaimNameModal: React.FC<ClaimNameModalProps> = ({ address, currencyName, modalIsOpen, closeModal }) => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { currentWallet, zecPrice: walletPrice, setSendTo, sendPageState } = useContext(ContextApp);
  const chain: ServerChainNameEnum | "" = currentWallet?.chain_name ?? "";
  const [name, setName] = useState<string>("");
  const [term, setTerm] = useState<ZnsTerm>("1y");
  const [availability, setAvailability] = useState<Availability>({ kind: "idle" });
  const [treasury, setTreasury] = useState<string | null>(null);

  // The treasury the mint watches: the one published in the ZNS SDK, which
  // every list download also checks the server reports.
  useEffect(() => {
    let live = true;
    ipcRenderer
      .invoke("zns:treasury", chain)
      .then((found: unknown) => live && setTreasury(typeof found === "string" ? found : null))
      .catch(() => live && setTreasury(null));
    return () => {
      live = false;
    };
  }, [chain]);

  // The mint prices a claim in dollars at the real ZEC rate, on testnet too.
  // The wallet keeps a price only on mainnet (TAZ has none to show), so on
  // testnet it is asked here, by the same call: over Nym, refused otherwise.
  const [askedPrice, setAskedPrice] = useState<number>(0);
  useEffect(() => {
    if (walletPrice > 0) return;
    let live = true;
    native
      .zec_price_over_mixnet()
      .then((raw: string) => {
        const price = Number(JSON.parse(raw)?.current_price);
        if (live && Number.isFinite(price) && price > 0) setAskedPrice(price);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [walletPrice]);
  const zecPrice = walletPrice > 0 ? walletPrice : askedPrice;

  const problem = name ? checkClaim(name, address, chain, term) : null;

  // Asked of the local list as the user types. Nothing leaves the machine.
  useEffect(() => {
    if (!name || checkClaim(name, address, chain, "1y") === "invalid-name") {
      setAvailability({ kind: "idle" });
      return;
    }
    let live = true;
    setAvailability({ kind: "checking" });
    const timer = setTimeout(async () => {
      const found = await resolveZnsAlias(name, chain);
      if (!live) return;
      if (found.ok) setAvailability({ kind: "taken", mine: found.address === address });
      else if (found.reason === "not-found") setAvailability({ kind: "free" });
      else setAvailability({ kind: "unknown", reasonKey: znsFailureKey(found.reason) });
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [name, address, chain]);

  const usd = name && !problem ? claimPriceUsd(name, term) : null;
  const zats = usd !== null ? claimPriceZats(usd, zecPrice) : null;
  const zec = zats !== null ? zatsToZec(zats) : null;
  const sendBusy = sendPageState.toaddrs.some(ToAddrClass.hasContent);
  const ready = availability.kind === "free" && !problem && zec !== null && !!treasury && !sendBusy;

  const [reviewing, setReviewing] = useState<boolean>(false);
  const [lateProblem, setLateProblem] = useState<string | null>(null);

  // Checked once more against a list under a minute old, as before any
  // payment to a name, then handed to Send.
  const review = async () => {
    if (!ready || !treasury || zec === null) return;
    setReviewing(true);
    setLateProblem(null);
    const fresh = await resolveZnsAlias(name, chain, { beforePayment: true });
    setReviewing(false);
    if (fresh.ok) {
      setAvailability({ kind: "taken", mine: fresh.address === address });
      return;
    }
    if (fresh.reason !== "not-found") {
      setLateProblem(t(znsFailureKey(fresh.reason)));
      return;
    }
    setSendTo(new ZcashURITarget(treasury, zec, claimMemo(term, name, address)));
    closeModal();
    navigate(routes.SEND);
  };

  const status = (): { text: string; tone: "neutral" | "invalid" | "valid" } | null => {
    if (problem) return { text: t(`znsclaim.problem.${problem}`), tone: "invalid" };
    switch (availability.kind) {
      case "checking":
        return { text: t("znsclaim.checking"), tone: "neutral" };
      case "free":
        return { text: t("znsclaim.free", { name: `${name}.zec` }), tone: "valid" };
      case "taken":
        return { text: t(availability.mine ? "znsclaim.yours" : "znsclaim.taken"), tone: "invalid" };
      case "unknown":
        return { text: t(availability.reasonKey), tone: "invalid" };
      default:
        return null;
    }
  };
  const shown = status();

  return (
    <Modal
      isOpen={modalIsOpen}
      onClose={closeModal}
      title={t("znsclaim.title")}
      footer={
        <>
          <Button variant="quiet" onClick={closeModal}>
            {t("close")}
          </Button>
          <Button variant="primary" disabled={!ready || reviewing} onClick={review}>
            {t("znsclaim.review")}
          </Button>
        </>
      }
    >
      <p className={styles.prIntro}>{t("znsclaim.intro")}</p>
      <div className={styles.prFields}>
        <TextField
          autoFocus
          label={t("znsclaim.name-label")}
          placeholder="alice"
          autoComplete="off"
          spellCheck={false}
          value={name}
          tone={shown?.tone ?? "neutral"}
          help={shown?.text}
          trailing={<span className={styles.prAside}>.zec</span>}
          onChange={(e) => setName(e.target.value.trim().toLowerCase())}
        />
        <div role="radiogroup" aria-label={t("znsclaim.term-label")} className={styles.actions}>
          {ZNS_TERMS.map((choice) => (
            <Button
              key={choice}
              size="small"
              variant={choice === term ? "primary" : "secondary"}
              aria-checked={choice === term}
              role="radio"
              onClick={() => setTerm(choice)}
            >
              {t(`znsclaim.term.${choice}`)}
            </Button>
          ))}
        </div>
      </div>

      {usd !== null && (
        <div className={styles.prOut}>
          <div>
            <div>
              <strong>
                {zec !== null ? `${zec.toFixed(8).replace(/\.?0+$/, "")} ${currencyName}` : t("znsclaim.no-price")}
              </strong>
              {` · $${usd}`}
            </div>
            <div className={styles.prAside}>
              {t("znsclaim.price-note", {
                margin: Math.round(ZNS_PRICE_MARGIN * 100),
                fee: ZNS_REFUND_FEE_ZEC,
                currency: currencyName,
              })}
            </div>
          </div>
        </div>
      )}
      {sendBusy && <div className={styles.noteWarn}>{t("znsclaim.send-busy")}</div>}
      {!treasury && <div className={styles.noteWarn}>{t("znsclaim.no-treasury")}</div>}
      {!!lateProblem && <div className={styles.noteWarn}>{lateProblem}</div>}
      <p className={styles.prAside}>{t("znsclaim.privacy")}</p>
    </Modal>
  );
};

export default ClaimNameModal;
