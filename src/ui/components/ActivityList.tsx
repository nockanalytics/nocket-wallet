import { formatNicks, formatNicksToNock } from "../../kernel/nicks";
import type { ActivityEntry } from "../../kernel/utxo";
import { formatActivityStatusLabel, truncateDigest } from "../view-model";

export interface ActivityListProps {
  readonly activities: readonly ActivityEntry[];
  readonly isVerified?: boolean;
}

function statusBadgeClass(status: ActivityEntry["status"]): string {
  switch (status) {
    case "confirmed":
      return "bg-emerald-950/80 text-emerald-300 border-emerald-800/70";
    case "pending":
      return "bg-amber-950/80 text-amber-300 border-amber-800/70";
    case "failed":
      return "bg-red-950/80 text-red-300 border-red-800/70";
  }
}

export function ActivityList({ activities, isVerified = true }: ActivityListProps) {
  if (activities.length === 0) {
    return (
      <section aria-label="Local Activity" className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-3">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-neutral-400">
          Local Activity
        </h2>
        <p className="mt-2 text-xs text-neutral-500">No local activity recorded yet.</p>
      </section>
    );
  }

  return (
    <section aria-label="Local Activity" className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-neutral-400">
          Local Activity
        </h2>
        {!isVerified ? (
          <span
            data-testid="activity-unverified-badge"
            className="rounded border border-amber-800/80 bg-amber-950/70 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
          >
            Unverified
          </span>
        ) : null}
      </div>
      <ul className="mt-2 divide-y divide-neutral-800">
        {activities.map((entry) => {
          const sign = entry.direction === "incoming" ? "+" : "-";
          const amountNock = formatNicksToNock(entry.amountNicks, {
            maxDecimals: 6,
            useGrouping: true,
          });
          const showUnverifiedIncoming =
            !isVerified && entry.direction === "incoming" && entry.status === "confirmed";
          return (
            <li key={entry.id} className="py-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-neutral-100">
                    {entry.direction === "incoming" ? "Received" : "Sent"}
                  </span>
                  {entry.lockKind === "coinbase" ? (
                    <span className="rounded bg-neutral-800 px-1 py-0.5 text-[10px] text-neutral-300">
                      coinbase
                    </span>
                  ) : null}
                  <span
                    className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                      showUnverifiedIncoming
                        ? "border-amber-800/70 bg-amber-950/80 text-amber-300"
                        : statusBadgeClass(entry.status)
                    }`}
                  >
                    {showUnverifiedIncoming ? "Unverified" : formatActivityStatusLabel(entry)}
                  </span>
                </div>
                <span className="font-mono font-medium text-neutral-100">
                  {sign}
                  {amountNock} NOCK
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-neutral-400">
                <span className="font-mono">
                  {entry.counterpartyPkh !== null
                    ? truncateDigest(entry.counterpartyPkh)
                    : truncateDigest(entry.id)}
                </span>
                <span>
                  {entry.height !== null ? `#${entry.height.toString()}` : "Unconfirmed"}
                  {entry.feeNicks !== null ? ` · fee ${formatNicks(entry.feeNicks)} nicks` : ""}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
