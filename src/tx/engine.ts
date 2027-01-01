/**
 * Consensus `TxEngineSettings` activation-height resolver derived directly from
 * `@nockbox/iris-sdk` (`DEFAULT_TX_ENGINE_ACTIVATION_HEIGHTS` & `BYTHOS_TX_ENGINE_SETTINGS`).
 *
 * Strictly uses `BigInt` block heights and fails closed on pre-v1 or negative heights.
 */

import {
  BYTHOS_TX_ENGINE_SETTINGS as SDK_BYTHOS_SETTINGS,
  DEFAULT_TX_ENGINE_ACTIVATION_HEIGHTS as SDK_ACTIVATION_HEIGHTS,
} from "@nockbox/iris-sdk";
import type * as sdkWasm from "@nockbox/iris-sdk/wasm";
import { parseNicksString } from "../kernel/nicks";
import type { NetworkId } from "../kernel/settings";
import { txErr, txOk, type TxResult } from "./conditions";

export interface TxEngineActivationRule {
  readonly activationHeight: bigint;
  readonly settings: Readonly<sdkWasm.TxEngineSettings>;
}

function freezeValidatedEngineSettings(
  raw: sdkWasm.TxEngineSettings
): Readonly<sdkWasm.TxEngineSettings> {
  // Validate fee strings through the single Nicks mold at module init.
  parseNicksString(raw.min_fee);
  parseNicksString(raw.cost_per_word);
  return Object.freeze({
    tx_engine_version: raw.tx_engine_version,
    tx_engine_patch: raw.tx_engine_patch,
    min_fee: raw.min_fee,
    cost_per_word: raw.cost_per_word,
    witness_word_div: raw.witness_word_div,
  });
}

function deriveMainnetV1ActivationRules(): readonly TxEngineActivationRule[] {
  const rules: TxEngineActivationRule[] = [];
  for (const [heightStr, rawSettings] of Object.entries(SDK_ACTIVATION_HEIGHTS)) {
    const settings = rawSettings as sdkWasm.TxEngineSettings;
    if (settings.tx_engine_version < 1) {
      continue;
    }
    const activationHeight = BigInt(heightStr);
    rules.push(
      Object.freeze({
        activationHeight,
        settings: freezeValidatedEngineSettings(settings),
      })
    );
  }
  rules.sort((a, b) =>
    a.activationHeight < b.activationHeight ? -1 : a.activationHeight > b.activationHeight ? 1 : 0
  );
  if (rules.length === 0) {
    throw new Error("No v1+ TxEngine activation rules derived from @nockbox/iris-sdk");
  }
  return Object.freeze(rules);
}

export const MAINNET_V1_ACTIVATION_RULES: readonly TxEngineActivationRule[] =
  deriveMainnetV1ActivationRules();

export const TESTNET_V1_TX_ENGINE_SETTINGS: Readonly<sdkWasm.TxEngineSettings> =
  freezeValidatedEngineSettings(SDK_BYTHOS_SETTINGS as sdkWasm.TxEngineSettings);

/**
 * Resolve exact consensus `TxEngineSettings` for `networkId` at PoW-verified `verifiedTipHeight`.
 * Fails closed (`unsupported_tx_engine_height`) for negative heights or pre-v1 mainnet heights.
 */
export function resolveTxEngineSettings(
  networkId: NetworkId,
  verifiedTipHeight: bigint
): TxResult<Readonly<sdkWasm.TxEngineSettings>> {
  if (typeof verifiedTipHeight !== "bigint" || verifiedTipHeight < 0n) {
    return txErr(
      "unsupported_tx_engine_height",
      "Verified tip height must be a non-negative bigint"
    );
  }

  if (networkId === "testnet") {
    return txOk(TESTNET_V1_TX_ENGINE_SETTINGS);
  }

  if (networkId !== "mainnet") {
    return txErr("unsupported_tx_engine_height", "Unsupported networkId for transaction engine");
  }

  let active: Readonly<sdkWasm.TxEngineSettings> | null = null;
  for (const rule of MAINNET_V1_ACTIVATION_RULES) {
    if (rule.activationHeight <= verifiedTipHeight) {
      active = rule.settings;
    } else {
      break;
    }
  }

  if (active === null) {
    return txErr(
      "unsupported_tx_engine_height",
      `Verified mainnet height ${verifiedTipHeight} is below v1 transaction engine activation`
    );
  }

  return txOk(active);
}
