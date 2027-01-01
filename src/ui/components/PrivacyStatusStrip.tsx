import type { PrivacyStripModel, StatusTone } from "../view-model";

export interface PrivacyStatusStripProps {
  readonly model: PrivacyStripModel;
}

const TONE_DOT: Record<StatusTone, string> = {
  green: "bg-emerald-400",
  amber: "bg-amber-400",
  red: "bg-red-500",
  neutral: "bg-neutral-500",
};

const TONE_TEXT: Record<StatusTone, string> = {
  green: "text-emerald-300",
  amber: "text-amber-300",
  red: "text-red-300",
  neutral: "text-neutral-300",
};

export function PrivacyStatusStrip({ model }: PrivacyStatusStripProps) {
  return (
    <section
      aria-label="Privacy and Verification Status"
      data-testid="privacy-status-strip"
      className="rounded-lg border border-neutral-800 bg-neutral-900/80 p-2.5 text-[11px] text-neutral-300"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-emerald-300">{model.filterScanLabel}</span>
        <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] text-neutral-200">
          {model.decoyLabel}
        </span>
      </div>
      <div className="mt-1.5 grid grid-cols-1 gap-1 border-t border-neutral-800 pt-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Headers</span>
          <span className="font-mono text-neutral-200">{model.tipLabel}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Anchor</span>
          <span className="font-mono text-neutral-200">{model.anchorLabel}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Quorum</span>
          <span className={`inline-flex items-center gap-1.5 font-mono ${TONE_TEXT[model.rpcTone]}`}>
            <span className={`h-2 w-2 rounded-full ${TONE_DOT[model.rpcTone]}`} />
            {model.rpcHealthLabel}
          </span>
        </div>
      </div>
      {model.sharedOperatorWarning !== null ? (
        <p
          role="note"
          data-testid="shared-operator-warning"
          className="mt-2 rounded border border-amber-800/80 bg-amber-950/50 p-1.5 text-[10px] leading-snug text-amber-200"
        >
          {model.sharedOperatorWarning}
        </p>
      ) : null}
    </section>
  );
}
