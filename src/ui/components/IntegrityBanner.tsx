import { useEffect, useState } from "react";
import { formatResetPendingWarning, type IntegrityBannerModel } from "../view-model";

export interface IntegrityBannerProps {
  readonly banner: IntegrityBannerModel;
  readonly onResetVerifier: () => void;
  readonly disableReset: boolean;
  readonly pendingReservations?: number;
}

export function IntegrityBanner({
  banner,
  onResetVerifier,
  disableReset,
  pendingReservations = 0,
}: IntegrityBannerProps) {
  const [confirmArmed, setConfirmArmed] = useState(false);

  useEffect(() => {
    setConfirmArmed(false);
  }, [banner.kind]);

  if (banner.kind === "verified" || banner.kind === "idle" || banner.kind === "syncing") {
    return null;
  }

  return (
    <section
      role="alert"
      data-testid="integrity-halt-banner"
      data-banner-kind={banner.kind}
      className="rounded-lg border border-red-700/80 bg-red-950/70 p-3 text-xs text-red-100"
    >
      <div className="font-semibold text-red-200">{banner.title}</div>
      <p className="mt-1 leading-relaxed text-red-100/90">{banner.body}</p>
      {banner.showResetAction ? (
        <div className="mt-2 space-y-2">
          {confirmArmed && pendingReservations > 0 ? (
            <p
              data-testid="banner-reset-pending-warning"
              className="rounded border border-amber-700 bg-amber-950/70 p-2 text-[11px] text-amber-100"
            >
              {formatResetPendingWarning(pendingReservations)}
            </p>
          ) : null}
          {!confirmArmed ? (
            <button
              type="button"
              data-testid="banner-reset-arm-button"
              onClick={() => setConfirmArmed(true)}
              disabled={disableReset}
              className="rounded bg-red-800 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
            >
              Reset Local Verifier State
            </button>
          ) : (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmArmed(false)}
                className="rounded border border-red-700/70 px-2.5 py-1 text-xs text-red-100 hover:bg-red-900/60"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="banner-reset-confirm-button"
                onClick={() => {
                  setConfirmArmed(false);
                  onResetVerifier();
                }}
                disabled={disableReset}
                className="rounded bg-red-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-600 disabled:opacity-50"
              >
                Confirm Reset
              </button>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
