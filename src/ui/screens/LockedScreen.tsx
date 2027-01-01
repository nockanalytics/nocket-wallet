import { useState, type FormEvent } from "react";
import { MAX_PASSWORD_LENGTH } from "../../vault/crypto";
import type { UiActionErrorCode, WalletEvent } from "../store";
import { formatUiActionError } from "../view-model";

export interface LockedScreenProps {
  readonly isBusy: boolean;
  readonly errorCode: UiActionErrorCode | null;
  readonly dispatch: (event: WalletEvent) => void;
}

export function LockedScreen({ isBusy, errorCode, dispatch }: LockedScreenProps) {
  const [password, setPassword] = useState("");

  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    const submitted = password;
    setPassword("");
    dispatch({ type: "submit_unlock", password: submitted });
  };

  return (
    <section aria-label="Locked Wallet" data-testid="locked-screen" className="space-y-4">
      <header>
        <h1 className="text-lg font-semibold tracking-tight text-neutral-100">Nocket Wallet</h1>
        <p className="mt-1 text-xs text-neutral-400">
          Vault is locked. Enter your password to decrypt keys locally.
        </p>
      </header>

      {errorCode !== null ? (
        <div
          role="alert"
          className="rounded-lg border border-red-800 bg-red-950/70 p-2.5 text-xs text-red-200"
        >
          {formatUiActionError(errorCode)}
        </div>
      ) : null}

      <form onSubmit={handleSubmit} className="space-y-3">
        <label className="block space-y-1 text-xs">
          <span className="text-neutral-300">Password</span>
          <input
            type="password"
            required
            maxLength={MAX_PASSWORD_LENGTH}
            value={password}
            onChange={(ev) => setPassword(ev.target.value)}
            autoComplete="current-password"
            spellCheck={false}
            data-testid="unlock-password-input"
            className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
          />
        </label>
        <button
          type="submit"
          disabled={isBusy}
          className="w-full rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          {isBusy ? "Unlocking…" : "Unlock"}
        </button>
      </form>
    </section>
  );
}
