/**
 * Locked cross-lane transport nouns and port interface.
 *
 * Pure compile-time TypeScript types only (zero runtime code, zero imports).
 * Kernel reducers and peeks import ONLY the data nouns below; ESLint forbids
 * referencing `PrivateChainTransport` inside any other file under `src/kernel/**`.
 */

export interface SpendableNote {
  readonly noteId: string; // "${nameFirst}:${nameLast}"
  readonly version: 1;
  readonly originPage: bigint;
  readonly nameFirst: string;
  readonly nameLast: string;
  readonly assetsNicks: bigint;
  readonly noteData: readonly {
    readonly key: string;
    readonly blobB64: string;
  }[];
  readonly protoNoteB64: string;
  readonly lockKind: "simple" | "coinbase";
}

export interface WatchBalanceEntry {
  readonly status: "exact" | "bounded" | "underflow";
  readonly balanceNicks: bigint;
  readonly minNicks?: bigint;
  readonly maxNicks?: bigint | null;
}

export interface SyncSnapshot {
  readonly state: "idle" | "syncing" | "verified" | "error" | "tamper_detected";
  readonly tipHeight: bigint | null;
  readonly tipBlockId: string | null;
  readonly checkpointHeight: bigint | null;
  readonly checkpointId: string | null;
  readonly filterTipHeight: bigint | null;
  readonly watchBalancesByFirstName: ReadonlyMap<string, WatchBalanceEntry>;
  readonly error: {
    readonly code: string;
    readonly detail: string;
    readonly isTamper: boolean;
  } | null;
}

export type QuorumNotesResult =
  | {
      readonly ok: true;
      readonly height: bigint;
      readonly blockId: string;
      readonly notesByFirstName: ReadonlyMap<string, readonly SpendableNote[]>;
    }
  | {
      readonly ok: false;
      readonly code: "divergence" | "height_skew" | "quorum_not_met" | "network_error";
      readonly detail: string;
    };

export interface BroadcastResult {
  readonly acceptedCount: number;
  readonly requiredK: number;
  readonly perUpstream: readonly {
    readonly origin: string;
    readonly ok: boolean;
    readonly error?: string;
  }[];
}

export type TxAcceptedResult =
  | { readonly ok: true; readonly accepted: boolean }
  | {
      readonly ok: false;
      readonly code: "divergence" | "quorum_not_met" | "network_error";
      readonly detail: string;
    };

export interface PrivateChainTransport {
  getSyncSnapshot(): SyncSnapshot;
  subscribeSync(cb: (s: SyncSnapshot) => void): () => void;
  setWatchlist(firstNames: readonly string[]): Promise<void>;
  fetchQuorumNotesByFirstName(firstNames: readonly string[]): Promise<QuorumNotesResult>;
  broadcastTransaction(rawTxProtoBytes: Uint8Array): Promise<BroadcastResult>;
  checkTransactionAccepted(txId: string): Promise<TxAcceptedResult>;
  resetLocalState(): Promise<void>;
}
