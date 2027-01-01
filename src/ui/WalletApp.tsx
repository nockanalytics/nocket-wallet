import { useSyncExternalStore } from "react";
import type { WalletRuntime } from "./runtime";
import { FatalStorageErrorScreen } from "./screens/FatalStorageErrorScreen";
import { HomeScreen } from "./screens/HomeScreen";
import { LockedScreen } from "./screens/LockedScreen";
import { OnboardingScreen } from "./screens/OnboardingScreen";
import { ReceiveScreen } from "./screens/ReceiveScreen";
import { SendScreen } from "./screens/SendScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { selectActiveAccount } from "./store";

export interface WalletAppProps {
  readonly runtime: WalletRuntime;
  readonly surface: "popup" | "sidepanel";
}

export function WalletApp({ runtime, surface }: WalletAppProps) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot);

  const shellClass =
    surface === "popup"
      ? "w-[380px] min-h-[580px] p-4 font-sans text-sm text-neutral-100"
      : "min-h-screen w-full max-w-xl mx-auto p-4 font-sans text-sm text-neutral-100";

  return (
    <main className={shellClass} data-surface={surface}>
      {state.phase === "booting" ? (
        <div className="py-12 text-center text-xs text-neutral-400">Initializing local wallet…</div>
      ) : state.phase === "fatal_storage_error" ? (
        <FatalStorageErrorScreen fatalCode={state.fatalCode} dispatch={runtime.dispatch} />
      ) : state.phase === "onboarding" ? (
        <OnboardingScreen
          onboarding={state.onboarding}
          isBusy={state.isBusy}
          errorCode={state.errorCode}
          dispatch={runtime.dispatch}
        />
      ) : state.phase === "locked" ? (
        <LockedScreen
          isBusy={state.isBusy}
          errorCode={state.errorCode}
          dispatch={runtime.dispatch}
        />
      ) : state.activeRoute === "receive" ? (
        <ReceiveScreen account={selectActiveAccount(state)} dispatch={runtime.dispatch} />
      ) : state.activeRoute === "send" ? (
        <SendScreen state={state} wasmApi={runtime.getWasmApi()} dispatch={runtime.dispatch} />
      ) : state.activeRoute === "settings" ? (
        <SettingsScreen state={state} dispatch={runtime.dispatch} />
      ) : (
        <HomeScreen state={state} surface={surface} dispatch={runtime.dispatch} />
      )}
    </main>
  );
}
