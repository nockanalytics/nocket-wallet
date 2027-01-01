import type { IntegrityBannerModel } from "../view-model";

export interface IntegrityBannerProps {
  readonly banner: IntegrityBannerModel;
  readonly onResetVerifier: () => void;
  readonly disableReset: boolean;
}

export function IntegrityBanner({
  banner,
  onResetVerifier,
  disableReset,
}: IntegrityBannerProps) {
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
        <button
          type="button"
          onClick={onResetVerifier}
          disabled={disableReset}
          className="mt-2 rounded bg-red-800 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
        >
          Reset Local Verifier State
        </button>
      ) : null}
    </section>
  );
}
