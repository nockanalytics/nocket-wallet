import { useState } from "react";
import type { DerivedAccount } from "../../vault/vault";
import { QrCodeSvg } from "../components/QrCodeSvg";
import type { WalletEvent } from "../store";

export interface ReceiveScreenProps {
  readonly account: DerivedAccount;
  readonly dispatch: (event: WalletEvent) => void;
}

type CopiedTarget = "pkh" | "simple" | "coinbase" | null;

export function ReceiveScreen({ account, dispatch }: ReceiveScreenProps) {
  const [copied, setCopied] = useState<CopiedTarget>(null);
  const [showFirstNames, setShowFirstNames] = useState(false);

  const copyValue = (target: CopiedTarget, value: string): void => {
    if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(value);
    }
    setCopied(target);
  };

  return (
    <section aria-label="Receive NOCK" data-testid="receive-screen" className="space-y-4">
      <header className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => dispatch({ type: "navigate", route: "home" })}
          className="rounded-md border border-neutral-700 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
        >
          Back
        </button>
        <h1 className="text-sm font-semibold text-neutral-100">Receive ({account.label})</h1>
        <span className="w-10" />
      </header>

      <div className="flex flex-col items-center rounded-xl border border-neutral-800 bg-neutral-900/90 p-4">
        <QrCodeSvg value={account.pkh} label={`QR code for ${account.label} v1 PKH address`} />
        <p className="mt-2 text-[11px] text-neutral-400">
          Generated locally offline. Share only your v1 PKH address to receive NOCK.
        </p>
      </div>

      <div className="rounded-lg border border-neutral-800 bg-neutral-900/80 p-3">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-wide text-neutral-400">
            v1 PKH Address
          </span>
          <button
            type="button"
            onClick={() => copyValue("pkh", account.pkh)}
            className="text-xs font-medium text-emerald-400 hover:text-emerald-300"
          >
            {copied === "pkh" ? "Copied" : "Copy"}
          </button>
        </div>
        <div
          data-testid="receive-pkh"
          className="mt-1.5 break-all rounded bg-neutral-950 p-2 font-mono text-xs text-neutral-100"
        >
          {account.pkh}
        </div>
      </div>

      <div className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-3">
        <button
          type="button"
          data-testid="toggle-first-names"
          aria-expanded={showFirstNames}
          onClick={() => setShowFirstNames((prev) => !prev)}
          className="flex w-full items-center justify-between text-xs font-medium text-neutral-300 hover:text-neutral-100"
        >
          <span>Derived First Names (advanced / local filter keys)</span>
          <span>{showFirstNames ? "Hide" : "Show"}</span>
        </button>

        {showFirstNames ? (
          <div className="mt-3 space-y-2.5 border-t border-neutral-800 pt-2.5">
            <div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-neutral-400">Simple lock first_name</span>
                <button
                  type="button"
                  onClick={() => copyValue("simple", account.simpleFirstName)}
                  className="text-emerald-400 hover:text-emerald-300"
                >
                  {copied === "simple" ? "Copied" : "Copy"}
                </button>
              </div>
              <div
                data-testid="receive-simple-first-name"
                className="mt-1 break-all rounded bg-neutral-950 p-2 font-mono text-[11px] text-neutral-200"
              >
                {account.simpleFirstName}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-neutral-400">Coinbase lock first_name</span>
                <button
                  type="button"
                  onClick={() => copyValue("coinbase", account.coinbaseFirstName)}
                  className="text-emerald-400 hover:text-emerald-300"
                >
                  {copied === "coinbase" ? "Copied" : "Copy"}
                </button>
              </div>
              <div
                data-testid="receive-coinbase-first-name"
                className="mt-1 break-all rounded bg-neutral-950 p-2 font-mono text-[11px] text-neutral-200"
              >
                {account.coinbaseFirstName}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
