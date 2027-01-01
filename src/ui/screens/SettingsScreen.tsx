import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  DEFAULT_WALLET_SETTINGS,
  hasSharedOperatorSingleRpc,
  MAX_AUTO_LOCK_MINUTES,
  MAX_COINBASE_TIMELOCK_BLOCKS,
  MIN_AUTO_LOCK_MINUTES,
  MIN_COINBASE_TIMELOCK_BLOCKS,
  validateSettings,
  type DecoyCount,
  type NetworkId,
  type RpcEndpointConfig,
  type SettingsErrorCode,
} from "../../kernel/settings";
import { parseStrictDecimalBigInt } from "../storage";
import type { ReadyWalletState, WalletEvent } from "../store";
import {
  DECOY_COUNT_OPTIONS,
  SHARED_OPERATOR_SINGLE_RPC_WARNING,
  formatResetPendingWarning,
  formatUiActionError,
} from "../view-model";

export interface SettingsScreenProps {
  readonly state: ReadyWalletState;
  readonly dispatch: (event: WalletEvent) => void;
}

export function SettingsScreen({ state, dispatch }: SettingsScreenProps) {
  const [networkId, setNetworkId] = useState<NetworkId>(state.settings.networkId);
  const [rpcEndpoints, setRpcEndpoints] = useState<readonly RpcEndpointConfig[]>(
    state.settings.rpcEndpoints
  );
  const [requiredK, setRequiredK] = useState<number>(state.settings.requiredK);
  const [decoyCount, setDecoyCount] = useState<DecoyCount>(state.settings.decoyCount);
  const [mirrorOrigin, setMirrorOrigin] = useState<string>(state.settings.mirrorOrigin);
  const [autoLockStr, setAutoLockStr] = useState<string>(String(state.settings.autoLockMinutes));
  const [timelockStr, setTimelockStr] = useState<string>(
    state.settings.coinbaseTimelockBlocks.toString()
  );

  const [newRpcLabel, setNewRpcLabel] = useState("");
  const [newRpcOrigin, setNewRpcOrigin] = useState("");
  const [localErrorCode, setLocalErrorCode] = useState<SettingsErrorCode | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmResetArmed, setConfirmResetArmed] = useState(false);
  const pendingSaveRevisionRef = useRef<number | null>(null);

  // Sync local form fields strictly when committed settings change.
  useEffect(() => {
    setNetworkId(state.settings.networkId);
    setRpcEndpoints(state.settings.rpcEndpoints);
    setRequiredK(state.settings.requiredK);
    setDecoyCount(state.settings.decoyCount);
    setMirrorOrigin(state.settings.mirrorOrigin);
    setAutoLockStr(String(state.settings.autoLockMinutes));
    setTimelockStr(state.settings.coinbaseTimelockBlocks.toString());
  }, [state.settings]);

  // Show "Settings saved" strictly after `settingsRevision` advances cleanly with no error.
  useEffect(() => {
    if (pendingSaveRevisionRef.current === null) {
      return;
    }
    if (state.actionErrorCode !== null) {
      pendingSaveRevisionRef.current = null;
      setSavedNotice(false);
      return;
    }
    if (state.settingsRevision > pendingSaveRevisionRef.current) {
      pendingSaveRevisionRef.current = null;
      setSavedNotice(true);
    }
  }, [state.settingsRevision, state.actionErrorCode]);

  const enabledCount = rpcEndpoints.filter((ep) => ep.enabled).length;
  const kOptions = Array.from({ length: Math.max(1, enabledCount) }, (_, idx) => idx + 1);
  const pendingReservations = state.utxoState.reservations.size;
  const showSharedOperatorWarning = hasSharedOperatorSingleRpc({
    ...state.settings,
    rpcEndpoints,
    requiredK,
    mirrorOrigin,
  });

  const handleAddRpc = (): void => {
    setLocalErrorCode(null);
    setSavedNotice(false);
    const probe = validateSettings({
      ...DEFAULT_WALLET_SETTINGS,
      rpcEndpoints: [
        ...rpcEndpoints,
        { origin: newRpcOrigin, label: newRpcLabel, enabled: true },
      ],
      requiredK: 1,
    });
    if (!probe.ok) {
      setLocalErrorCode(probe.code);
      return;
    }
    setRpcEndpoints(probe.settings.rpcEndpoints);
    setNewRpcLabel("");
    setNewRpcOrigin("");
  };

  const handleToggleRpc = (origin: string): void => {
    setLocalErrorCode(null);
    setSavedNotice(false);
    const next = rpcEndpoints.map((ep) =>
      ep.origin === origin ? { ...ep, enabled: !ep.enabled } : ep
    );
    const nextEnabled = next.filter((ep) => ep.enabled).length;
    setRpcEndpoints(next);
    if (nextEnabled > 0 && requiredK > nextEnabled) {
      setRequiredK(nextEnabled);
    }
  };

  const handleRemoveRpc = (origin: string): void => {
    setLocalErrorCode(null);
    setSavedNotice(false);
    const next = rpcEndpoints.filter((ep) => ep.origin !== origin);
    const nextEnabled = next.filter((ep) => ep.enabled).length;
    setRpcEndpoints(next);
    if (nextEnabled > 0 && requiredK > nextEnabled) {
      setRequiredK(nextEnabled);
    }
  };

  const handleSave = (e: FormEvent): void => {
    e.preventDefault();
    setLocalErrorCode(null);
    setSavedNotice(false);

    const parsedAutoLock = parseStrictDecimalBigInt(autoLockStr.trim());
    if (parsedAutoLock === null || parsedAutoLock > BigInt(Number.MAX_SAFE_INTEGER)) {
      setLocalErrorCode("invalid_auto_lock_minutes");
      return;
    }
    const autoLockMinutes = Number(parsedAutoLock);
    const coinbaseTimelockBlocks = parseStrictDecimalBigInt(timelockStr.trim());
    if (coinbaseTimelockBlocks === null) {
      setLocalErrorCode("invalid_coinbase_timelock");
      return;
    }

    const validated = validateSettings({
      networkId,
      rpcEndpoints,
      requiredK,
      mirrorOrigin,
      decoyCount,
      coinbaseTimelockBlocks,
      autoLockMinutes,
      fiatPriceEnabled: state.settings.fiatPriceEnabled,
    });
    if (!validated.ok) {
      setLocalErrorCode(validated.code);
      return;
    }

    pendingSaveRevisionRef.current = state.settingsRevision;
    dispatch({ type: "save_settings_requested", settings: validated.settings });
  };

  const activeError = localErrorCode ?? state.actionErrorCode;

  return (
    <section
      aria-label="Multi-RPC and Privacy Settings"
      data-testid="settings-screen"
      className="space-y-4"
    >
      <header className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => dispatch({ type: "navigate", route: "home" })}
          className="rounded-md border border-neutral-700 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
        >
          Back
        </button>
        <h1 className="text-sm font-semibold text-neutral-100">Privacy & RPC Settings</h1>
        <span className="w-10" />
      </header>

      {activeError !== null ? (
        <div
          role="alert"
          data-testid="settings-error"
          className="rounded-lg border border-red-800 bg-red-950/70 p-2.5 text-xs text-red-200"
        >
          {formatUiActionError(activeError)}
        </div>
      ) : null}

      {savedNotice && activeError === null ? (
        <div
          data-testid="settings-saved-notice"
          className="rounded-lg border border-emerald-800 bg-emerald-950/60 p-2 text-xs text-emerald-200"
        >
          Settings saved. Changing network, mirror, or RPC quorum invalidates cached UTXOs and
          triggers fresh verification.
        </div>
      ) : null}

      {showSharedOperatorWarning ? (
        <div
          role="note"
          data-testid="settings-shared-operator-warning"
          className="rounded-lg border border-amber-700/80 bg-amber-950/60 p-2.5 text-xs text-amber-100"
        >
          {SHARED_OPERATOR_SINGLE_RPC_WARNING}
        </div>
      ) : null}

      <form onSubmit={handleSave} className="space-y-3.5 text-xs">
        <fieldset className="space-y-2 rounded-lg border border-neutral-800 bg-neutral-900/70 p-3">
          <legend className="px-1 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">
            RPC Endpoints
          </legend>
          <ul className="space-y-1.5">
            {rpcEndpoints.map((ep) => (
              <li
                key={ep.origin}
                className="flex items-center justify-between gap-2 rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5"
              >
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={ep.enabled}
                    onChange={() => handleToggleRpc(ep.origin)}
                    data-testid={`rpc-toggle-${ep.origin}`}
                  />
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-neutral-100">{ep.label}</span>
                    <span className="block truncate font-mono text-[10px] text-neutral-400">
                      {ep.origin}
                    </span>
                  </span>
                </label>
                <button
                  type="button"
                  onClick={() => handleRemoveRpc(ep.origin)}
                  className="text-[11px] text-red-400 hover:text-red-300"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>

          <div className="space-y-1.5 border-t border-neutral-800 pt-2">
            <div className="grid grid-cols-2 gap-1.5">
              <input
                type="text"
                placeholder="Label (e.g. Local Node)"
                value={newRpcLabel}
                onChange={(ev) => setNewRpcLabel(ev.target.value)}
                data-testid="add-rpc-label-input"
                className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
              />
              <input
                type="text"
                placeholder="https://rpc.example.com"
                value={newRpcOrigin}
                onChange={(ev) => setNewRpcOrigin(ev.target.value)}
                data-testid="add-rpc-origin-input"
                className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-xs text-neutral-100"
              />
            </div>
            <button
              type="button"
              data-testid="add-rpc-button"
              onClick={handleAddRpc}
              className="rounded border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-[11px] font-medium text-neutral-100 hover:bg-neutral-700"
            >
              Add RPC Endpoint
            </button>
          </div>
        </fieldset>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="block space-y-1">
            <span className="text-neutral-300">Quorum (k of {enabledCount})</span>
            <select
              data-testid="settings-quorum-select"
              value={requiredK}
              onChange={(ev) => {
                setSavedNotice(false);
                setRequiredK(Number(ev.target.value));
              }}
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2 py-1.5 text-xs text-neutral-100"
            >
              {kOptions.map((k) => (
                <option key={k} value={k}>
                  {k} of {enabledCount}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-neutral-300">Network</span>
            <select
              data-testid="settings-network-select"
              value={networkId}
              onChange={(ev) => {
                setSavedNotice(false);
                setNetworkId(ev.target.value as NetworkId);
              }}
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2 py-1.5 text-xs text-neutral-100"
            >
              <option value="mainnet">Mainnet</option>
              <option value="testnet" disabled>
                Testnet (coming soon)
              </option>
            </select>
          </label>
        </div>

        <div className="space-y-1">
          <span className="text-neutral-300">Decoy Cover Queries</span>
          <div className="grid grid-cols-3 gap-1.5">
            {DECOY_COUNT_OPTIONS.map((count) => (
              <button
                key={count}
                type="button"
                data-testid={`decoy-option-${count}`}
                aria-pressed={decoyCount === count}
                onClick={() => {
                  setSavedNotice(false);
                  setDecoyCount(count);
                }}
                className={`rounded-lg border px-2 py-1.5 text-xs font-medium ${
                  decoyCount === count
                    ? "border-emerald-500 bg-emerald-950/70 text-emerald-200"
                    : "border-neutral-700 bg-neutral-900 text-neutral-300 hover:bg-neutral-800"
                }`}
              >
                {count}
                {count === 4 ? " (Default)" : ""}
              </button>
            ))}
          </div>
        </div>

        <label className="block space-y-1">
          <span className="text-neutral-300">Filter & Snapshot Mirror Origin</span>
          <input
            type="text"
            value={mirrorOrigin}
            onChange={(ev) => {
              setSavedNotice(false);
              setMirrorOrigin(ev.target.value);
            }}
            data-testid="settings-mirror-input"
            className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 font-mono text-xs text-neutral-100"
          />
        </label>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="block space-y-1">
            <span className="text-neutral-300">
              Auto-Lock ({MIN_AUTO_LOCK_MINUTES}–{MAX_AUTO_LOCK_MINUTES} min)
            </span>
            <input
              type="text"
              inputMode="numeric"
              value={autoLockStr}
              onChange={(ev) => {
                setSavedNotice(false);
                setAutoLockStr(ev.target.value);
              }}
              data-testid="settings-autolock-input"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 font-mono text-xs text-neutral-100"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-neutral-300">
              Coinbase Maturity ({MIN_COINBASE_TIMELOCK_BLOCKS.toString()}–
              {MAX_COINBASE_TIMELOCK_BLOCKS.toString()})
            </span>
            <input
              type="text"
              inputMode="numeric"
              value={timelockStr}
              onChange={(ev) => {
                setSavedNotice(false);
                setTimelockStr(ev.target.value);
              }}
              data-testid="settings-timelock-input"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 font-mono text-xs text-neutral-100"
            />
          </label>
        </div>

        <button
          type="submit"
          data-testid="save-settings-button"
          disabled={state.sendInFlight}
          className="w-full rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          Save Settings
        </button>
      </form>

      <section className="space-y-2 rounded-lg border border-red-900/70 bg-red-950/30 p-3 text-xs">
        <div className="font-semibold text-red-200">Reset Local Verifier State</div>
        <p className="text-[11px] text-neutral-300">
          Clears cached compact filters, PoW headers, and local UTXO cache. Your encrypted vault
          and recovery phrase are never deleted.
        </p>

        {pendingReservations > 0 ? (
          <p
            role="alert"
            data-testid="reset-pending-warning"
            className="rounded border border-amber-700 bg-amber-950/70 p-2 text-[11px] text-amber-100"
          >
            {formatResetPendingWarning(pendingReservations)}
          </p>
        ) : null}

        {!confirmResetArmed ? (
          <button
            type="button"
            data-testid="reset-verifier-arm-button"
            disabled={state.sendInFlight}
            onClick={() => setConfirmResetArmed(true)}
            className="rounded-lg border border-red-700 bg-red-950 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-900 disabled:opacity-50"
          >
            Reset Local Verifier State
          </button>
        ) : (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setConfirmResetArmed(false)}
              className="rounded-lg border border-neutral-700 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-900"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="reset-verifier-confirm-button"
              disabled={state.sendInFlight}
              onClick={() => {
                setConfirmResetArmed(false);
                dispatch({ type: "reset_verifier_requested" });
              }}
              className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-600 disabled:opacity-50"
            >
              Confirm Reset
            </button>
          </div>
        )}
      </section>
    </section>
  );
}
