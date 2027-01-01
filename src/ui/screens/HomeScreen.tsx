import { formatNicks, formatNicksToNock } from "../../kernel/nicks";
import { ActivityList } from "../components/ActivityList";
import { IntegrityBanner } from "../components/IntegrityBanner";
import { PrivacyStatusStrip } from "../components/PrivacyStatusStrip";
import {
  selectActiveAccount,
  selectBalances,
  selectCanSend,
  selectIntegrity,
  type ReadyWalletState,
  type WalletEvent,
} from "../store";
import {
  classifyIntegrityBanner,
  derivePrivacyStripModel,
  formatUiActionError,
} from "../view-model";

export interface HomeScreenProps {
  readonly state: ReadyWalletState;
  readonly surface: "popup" | "sidepanel";
  readonly dispatch: (event: WalletEvent) => void;
}

export function HomeScreen({ state, surface, dispatch }: HomeScreenProps) {
  const activeAccount = selectActiveAccount(state);
  const balances = selectBalances(state);
  const integrity = selectIntegrity(state);
  const canSend = selectCanSend(state);
  const banner = classifyIntegrityBanner(state.syncSnapshot, integrity, state.lastQuorumError);
  const privacyStrip = derivePrivacyStripModel(
    state.syncSnapshot,
    state.settings,
    state.lastQuorumError
  );

  const canOpenSidePanel =
    surface === "popup" &&
    typeof chrome !== "undefined" &&
    chrome.sidePanel !== undefined &&
    typeof chrome.sidePanel.open === "function";

  const handleOpenSidePanel = (): void => {
    // Lock popup context immediately so two unlocked contexts never run concurrently.
    dispatch({ type: "lock_requested" });
    const closePopup = (): void => {
      if (typeof window !== "undefined" && typeof window.close === "function") {
        window.close();
      }
    };
    if (
      typeof chrome !== "undefined" &&
      chrome.tabs !== undefined &&
      chrome.sidePanel !== undefined
    ) {
      void chrome.tabs
        .query({ active: true, currentWindow: true })
        .then((tabs) => {
          const windowId = tabs[0]?.windowId;
          if (windowId !== undefined) {
            return chrome.sidePanel.open({ windowId });
          }
          return undefined;
        })
        .finally(closePopup);
      return;
    }
    closePopup();
  };

  return (
    <div className="space-y-3" data-testid="home-screen">
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <select
            aria-label="Select Account"
            data-testid="account-switcher"
            value={activeAccount.index}
            disabled={state.sendInFlight}
            onChange={(ev) =>
              dispatch({ type: "select_account", accountIndex: Number(ev.target.value) })
            }
            className="max-w-[155px] truncate rounded-md border border-neutral-700 bg-neutral-900 px-2 py-1 text-xs font-medium text-neutral-100"
          >
            {state.accounts.map((acc) => (
              <option key={acc.index} value={acc.index}>
                {acc.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={state.sendInFlight}
            onClick={() => dispatch({ type: "add_account_requested" })}
            title="Add Account"
            className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800 disabled:opacity-50"
          >
            +
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {canOpenSidePanel ? (
            <button
              type="button"
              onClick={handleOpenSidePanel}
              className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-1 text-[11px] text-neutral-300 hover:bg-neutral-800"
            >
              Side Panel
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => dispatch({ type: "navigate", route: "settings" })}
            className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-1 text-[11px] text-neutral-300 hover:bg-neutral-800"
          >
            Settings
          </button>
          <button
            type="button"
            onClick={() => dispatch({ type: "lock_requested" })}
            className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-1 text-[11px] text-neutral-300 hover:bg-neutral-800"
          >
            Lock
          </button>
        </div>
      </header>

      {state.actionErrorCode !== null ? (
        <div
          role="alert"
          className="rounded-lg border border-red-800 bg-red-950/70 p-2 text-xs text-red-200"
        >
          {formatUiActionError(state.actionErrorCode)}
        </div>
      ) : null}

      <IntegrityBanner
        banner={banner}
        disableReset={state.sendInFlight}
        pendingReservations={state.utxoState.reservations.size}
        onResetVerifier={() => dispatch({ type: "reset_verifier_requested" })}
      />

      <section
        aria-label="Account Balances"
        className="rounded-xl border border-neutral-800 bg-neutral-900/90 p-3.5"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] uppercase tracking-wide text-neutral-400">Available</span>
            {!integrity.ok ? (
              <span
                data-testid="balance-verification-badge"
                className="rounded border border-amber-800/80 bg-amber-950/70 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
              >
                {state.isSyncingNotes || state.syncSnapshot.state === "syncing"
                  ? "Syncing"
                  : "Unverified"}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            disabled={state.isSyncingNotes || state.sendInFlight}
            onClick={() => dispatch({ type: "sync_notes_requested" })}
            className="text-[11px] text-neutral-400 hover:text-neutral-200 disabled:opacity-50"
          >
            {state.isSyncingNotes ? "Syncing…" : "Refresh"}
          </button>
        </div>

        <div data-testid="balance-available-nock" className="mt-1 font-mono text-2xl font-semibold text-neutral-50">
          {formatNicksToNock(balances.availableNicks, { useGrouping: true })} NOCK
        </div>
        <div data-testid="balance-available-nicks" className="font-mono text-[11px] text-neutral-400">
          {formatNicks(balances.availableNicks)} nicks
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2 border-t border-neutral-800 pt-2.5 text-xs">
          <div>
            <div className="text-[11px] text-neutral-400">Maturing (coinbase)</div>
            <div
              data-testid="balance-maturing-nock"
              className={`font-mono font-medium ${balances.maturingNicks > 0n ? "text-amber-300" : "text-neutral-300"}`}
            >
              {formatNicksToNock(balances.maturingNicks, { useGrouping: true })} NOCK
            </div>
            <div data-testid="balance-maturing-nicks" className="font-mono text-[10px] text-neutral-500">
              {formatNicks(balances.maturingNicks)} nicks
            </div>
          </div>

          <div>
            <div className="text-[11px] text-neutral-400">Pending (in-flight)</div>
            <div
              data-testid="balance-pending-nock"
              className={`font-mono font-medium ${balances.pendingNicks > 0n ? "text-amber-300" : "text-neutral-300"}`}
            >
              {formatNicksToNock(balances.pendingNicks, { useGrouping: true })} NOCK
            </div>
            <div data-testid="balance-pending-nicks" className="font-mono text-[10px] text-neutral-500">
              {formatNicks(balances.pendingNicks)} nicks
            </div>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="home-send-button"
            disabled={!canSend || balances.availableNicks === 0n}
            onClick={() => dispatch({ type: "navigate", route: "send" })}
            className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-neutral-800 disabled:text-neutral-500"
          >
            Send
          </button>
          <button
            type="button"
            data-testid="home-receive-button"
            onClick={() => dispatch({ type: "navigate", route: "receive" })}
            className="rounded-lg border border-neutral-700 bg-neutral-950 px-3 py-2 text-xs font-medium text-neutral-100 hover:bg-neutral-800"
          >
            Receive
          </button>
        </div>
      </section>

      <PrivacyStatusStrip model={privacyStrip} />

      <ActivityList activities={state.utxoState.activities} isVerified={integrity.ok} />
    </div>
  );
}
