import { useEffect, useState, type FormEvent } from "react";
import { MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH } from "../../vault/crypto";
import type { OnboardingDraft, UiActionErrorCode, WalletEvent } from "../store";
import { ONBOARDING_BACKUP_WARNING, formatUiActionError } from "../view-model";

export interface OnboardingScreenProps {
  readonly onboarding: OnboardingDraft;
  readonly isBusy: boolean;
  readonly errorCode: UiActionErrorCode | null;
  readonly dispatch: (event: WalletEvent) => void;
}

export function OnboardingScreen({
  onboarding,
  isBusy,
  errorCode,
  dispatch,
}: OnboardingScreenProps) {
  const [word0, setWord0] = useState("");
  const [word1, setWord1] = useState("");
  const [word2, setWord2] = useState("");
  const [importMnemonic, setImportMnemonic] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  // Clear ephemeral local inputs whenever the onboarding step changes (including idle timeout).
  useEffect(() => {
    setWord0("");
    setWord1("");
    setWord2("");
    setImportMnemonic("");
    setPassword("");
    setConfirmPassword("");
  }, [onboarding.step]);

  // Unmount cleanup immediately drops ephemeral mnemonic from runtime snapshot.
  useEffect(() => {
    return () => {
      dispatch({ type: "cancel_onboarding" });
    };
  }, [dispatch]);

  const handleCancel = (): void => {
    setWord0("");
    setWord1("");
    setWord2("");
    setImportMnemonic("");
    setPassword("");
    setConfirmPassword("");
    dispatch({ type: "cancel_onboarding" });
  };

  const handleVerifySubmit = (e: FormEvent): void => {
    e.preventDefault();
    const answers: readonly [string, string, string] = [word0, word1, word2];
    setWord0("");
    setWord1("");
    setWord2("");
    dispatch({ type: "verify_words_submitted", answers });
  };

  const handlePasswordSubmit = (e: FormEvent): void => {
    e.preventDefault();
    const submittedPassword = password;
    const submittedConfirm = confirmPassword;
    const submittedImportMnemonic = onboarding.step === "import" ? importMnemonic : undefined;
    const passwordFieldsValid =
      submittedPassword.length >= MIN_PASSWORD_LENGTH &&
      submittedPassword.length <= MAX_PASSWORD_LENGTH &&
      submittedPassword === submittedConfirm;
    setPassword("");
    setConfirmPassword("");
    if (onboarding.step === "import" && passwordFieldsValid) {
      setImportMnemonic("");
    }
    dispatch({
      type: "submit_onboarding_password",
      password: submittedPassword,
      confirmPassword: submittedConfirm,
      ...(submittedImportMnemonic !== undefined ? { mnemonic: submittedImportMnemonic } : {}),
    });
  };

  return (
    <section aria-label="Wallet Onboarding" className="space-y-4">
      <header>
        <h1 className="text-lg font-semibold tracking-tight text-neutral-100">Nocket Wallet</h1>
        <p className="mt-1 text-xs text-neutral-400">
          RPC-private Nockchain v1 wallet with local proof-of-work and compact-filter verification.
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

      {onboarding.step === "choose" ? (
        <div className="space-y-2.5 pt-2">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => dispatch({ type: "start_create" })}
            className="w-full rounded-lg bg-emerald-600 px-3 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            Create New Wallet
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => dispatch({ type: "start_import" })}
            className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-3 py-2.5 text-sm font-medium text-neutral-100 hover:bg-neutral-800 disabled:opacity-50"
          >
            Import Recovery Phrase
          </button>
        </div>
      ) : null}

      {onboarding.step === "backup" ? (
        <div className="space-y-3">
          <div className="rounded-lg border border-amber-700/80 bg-amber-950/60 p-2.5 text-xs text-amber-100">
            {ONBOARDING_BACKUP_WARNING}
          </div>
          <ol
            data-testid="backup-mnemonic-grid"
            className="grid grid-cols-3 gap-1.5 rounded-lg border border-neutral-800 bg-neutral-900 p-2.5 text-xs"
          >
            {onboarding.mnemonic.split(" ").map((word, idx) => (
              <li
                key={idx}
                className="flex items-center gap-1 rounded bg-neutral-950 px-1.5 py-1 font-mono text-neutral-100"
              >
                <span className="text-[10px] text-neutral-500">{idx + 1}.</span>
                <span>{word}</span>
              </li>
            ))}
          </ol>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleCancel}
              className="rounded-lg border border-neutral-700 px-3 py-2 text-xs font-medium text-neutral-300 hover:bg-neutral-900"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => dispatch({ type: "backup_confirmed" })}
              className="flex-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500"
            >
              I Wrote It Down — Verify
            </button>
          </div>
        </div>
      ) : null}

      {onboarding.step === "verify" ? (
        <form onSubmit={handleVerifySubmit} className="space-y-3">
          <p className="text-xs text-neutral-300">
            Enter the requested words from your 24-word recovery phrase to confirm your offline
            backup.
          </p>
          {onboarding.challengeIndices.map((wordIndex, idx) => {
            const val = idx === 0 ? word0 : idx === 1 ? word1 : word2;
            const setter = idx === 0 ? setWord0 : idx === 1 ? setWord1 : setWord2;
            return (
              <label key={wordIndex} className="block space-y-1 text-xs">
                <span className="text-neutral-300">Word #{wordIndex}</span>
                <input
                  type="text"
                  required
                  value={val}
                  onChange={(ev) => setter(ev.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="none"
                  data-testid={`verify-word-${idx}`}
                  className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 font-mono text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
                />
              </label>
            );
          })}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleCancel}
              className="rounded-lg border border-neutral-700 px-3 py-2 text-xs font-medium text-neutral-300 hover:bg-neutral-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="flex-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500"
            >
              Verify Backup
            </button>
          </div>
        </form>
      ) : null}

      {onboarding.step === "set_password" ? (
        <form onSubmit={handlePasswordSubmit} className="space-y-3">
          <p className="text-xs text-neutral-300">
            Set an encryption password (at least {MIN_PASSWORD_LENGTH} characters) to protect your
            local AES-256-GCM vault.
          </p>
          <label className="block space-y-1 text-xs">
            <span className="text-neutral-300">Password</span>
            <input
              type="password"
              required
              minLength={MIN_PASSWORD_LENGTH}
              maxLength={MAX_PASSWORD_LENGTH}
              value={password}
              onChange={(ev) => setPassword(ev.target.value)}
              autoComplete="new-password"
              spellCheck={false}
              data-testid="onboarding-password"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-neutral-300">Confirm Password</span>
            <input
              type="password"
              required
              minLength={MIN_PASSWORD_LENGTH}
              maxLength={MAX_PASSWORD_LENGTH}
              value={confirmPassword}
              onChange={(ev) => setConfirmPassword(ev.target.value)}
              autoComplete="new-password"
              spellCheck={false}
              data-testid="onboarding-confirm-password"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={handleCancel}
              className="rounded-lg border border-neutral-700 px-3 py-2 text-xs font-medium text-neutral-300 hover:bg-neutral-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isBusy}
              className="flex-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {isBusy ? "Encrypting Vault…" : "Create Encrypted Vault"}
            </button>
          </div>
        </form>
      ) : null}

      {onboarding.step === "import" ? (
        <form onSubmit={handlePasswordSubmit} className="space-y-3">
          <label className="block space-y-1 text-xs">
            <span className="text-neutral-300">Recovery Phrase (12 or 24 words)</span>
            <textarea
              rows={3}
              required
              value={importMnemonic}
              onChange={(ev) => setImportMnemonic(ev.target.value)}
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="none"
              data-testid="import-mnemonic-input"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 font-mono text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-neutral-300">
              Encryption Password (min {MIN_PASSWORD_LENGTH} characters)
            </span>
            <input
              type="password"
              required
              minLength={MIN_PASSWORD_LENGTH}
              maxLength={MAX_PASSWORD_LENGTH}
              value={password}
              onChange={(ev) => setPassword(ev.target.value)}
              autoComplete="new-password"
              spellCheck={false}
              data-testid="import-password"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-neutral-300">Confirm Password</span>
            <input
              type="password"
              required
              minLength={MIN_PASSWORD_LENGTH}
              maxLength={MAX_PASSWORD_LENGTH}
              value={confirmPassword}
              onChange={(ev) => setConfirmPassword(ev.target.value)}
              autoComplete="new-password"
              spellCheck={false}
              data-testid="import-confirm-password"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-2 text-xs text-neutral-100 focus:border-emerald-500 focus:outline-none"
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={handleCancel}
              className="rounded-lg border border-neutral-700 px-3 py-2 text-xs font-medium text-neutral-300 hover:bg-neutral-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isBusy}
              className="flex-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {isBusy ? "Importing Vault…" : "Import Wallet"}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
