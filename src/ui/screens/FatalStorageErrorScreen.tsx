import type { FatalStorageCode, WalletEvent } from "../store";
import { formatFatalStorageCopy } from "../view-model";

export interface FatalStorageErrorScreenProps {
  readonly fatalCode: FatalStorageCode;
  readonly dispatch: (event: WalletEvent) => void;
}

export function FatalStorageErrorScreen({
  fatalCode,
  dispatch,
}: FatalStorageErrorScreenProps) {
  const copy = formatFatalStorageCopy(fatalCode);

  return (
    <section
      role="alert"
      data-testid="fatal-storage-screen"
      data-fatal-code={fatalCode}
      className="space-y-4 rounded-lg border border-red-800 bg-red-950/60 p-4"
    >
      <h1 className="text-base font-semibold text-red-200">{copy.title}</h1>
      <p className="text-xs leading-relaxed text-red-100/90">{copy.body}</p>

      <div className="flex flex-wrap gap-2">
        {copy.canResetSettings ? (
          <button
            type="button"
            onClick={() => dispatch({ type: "reset_corrupt_settings_requested" })}
            className="rounded-lg bg-red-800 px-3 py-2 text-xs font-medium text-white hover:bg-red-700"
          >
            Reset Settings to Defaults
          </button>
        ) : null}
        {copy.canResetCache ? (
          <button
            type="button"
            onClick={() => dispatch({ type: "reset_corrupt_utxo_requested" })}
            className="rounded-lg bg-red-800 px-3 py-2 text-xs font-medium text-white hover:bg-red-700"
          >
            Reset Local UTXO Cache
          </button>
        ) : null}
      </div>
    </section>
  );
}
