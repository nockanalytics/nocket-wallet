/**
 * Static canonical Nockchain mainnet Tip5 Base58 decoy pool (`SEC-06`).
 *
 * Contains 32 unique lightweight canonical Tip5 digests (zero user-derived data) pre-verified
 * against `nocket-wasm` `encodeWalletGetBalanceByFirstNameRequest`. Exceeds the `decoyCount + 1`
 * minimum (9) for the maximum `WalletSettings.decoyCount` (8).
 *
 * Threat-model note: static open-source decoys mitigate passive traffic correlation and casual
 * request-log scraping across multiple independent RPC operators; they do NOT hide watched
 * addresses from a single adversarial RPC operator when `requiredK === 1`.
 */
export const MAINNET_DECOY_POOL: readonly string[] = Object.freeze([
  "9XgPUx44j9gD3QRy88WzTrZP6ia1eUKgVnBZ5chtxUmpcMGKysJjvvp",
  "9EhcJiGhAPcWLYrR9DL4ZPjU2Z9XT6FT2ZFkEEwmSQv7ES2TMC7p6Up",
  "8VcYwRR5uzvBpYSDYqmek2jTLUhHckjVQ1vZ5EbWjPg7d8gNavecgoF",
  "62pkTGeAai3vL27vmER1DQF1w2JBNqneUrCnk7ddH1eN5XpsWDzhMz9",
  "7jHmxzZXqSuqZjNJcKDAH1vAYVvt17UJ1XkSENj28zDwyYRA1eyDLXj",
  "9vKX1PJTgBe1fpfiCdCrr7om1GCYomqccFcv4mqqiEFLoXzmmCaDC5D",
  "2qiNuGaB6nQ4v1dTBrpmsjXiSVsrJEy35pRwemXP9MqcWiCJQKLkGRc",
  "9AHc8XiSUrAfwc2MEHUzCLjErz1MVWuYyp34JEZ7Z8dU4f48ukAw3xr",
  "2MZzgontxuHtvWC8g1DsgdmPdbFYrajThcq7cVoSqq7Xb4VwFAqpjUo",
  "33zBqBBtEJLGPPVd6xRjCc1zBMqXBFNKwqkfqx9hracTadTAQmLmWzW",
  "CBnoF7tp114bjU231jNPaWXyh8DZscRQvaZf6LpXaBZ26siuv6v5jTm",
  "5UbVEcH1FgTDqwME3KKPuBQ3cmtRDDZgWWxwt5JuGUco5PbrYyBUQaP",
  "6r6ZyAVbc5t8E7bGuP5PvWQJjMa4Eb3TvRwj6WYveAMUDp52peXx2MQ",
  "4x3uuaZSV9dNRePEWCHDPzPQ3MwHEYg8Q4Nm1uMdN8fBduvkPjC8RH7",
  "4iSpAZcGrdnEQgLiYbrT5tYmbxR18U2Y5mcyefPSAu9eeJS6ETL4QNS",
  "C5uYWLwHAgWBZzNKTHLNsKUVzUhssrxQogjKE8itGdgs4c4dwnP3WAN",
  "7XeRJr248QWgtg9hJCm1B2SKHvM2CjB9s99L8faJtf5CYSwcASwQSr8",
  "7Fzbw6LC4Re51MFoyGEJNkcJXiHot1dMX94XaLE6jZR6LxDcExQGo6T",
  "BnrLvMPKyyxf6zWhBoPFgwyxaduEKgFeZ63xDsg7PUgjWBZcUKtkA9",
  "2wyqQUordFhhRWvLH7kt4rPU7if6TJMQoTzpCEjP1mSb8iR3DchRWuz",
  "4jP9AysFC3rieDJkydr9Qgq2qdvaqHay69FQdTsjtV3z8qVPsVQbwo4",
  "tTMK95pe1yHV1n9i5n3tfetB5hJ3PnrA9n2A3S3rFiSviaQ4D7DVLm",
  "3LR3MFJ4knTgsUv2AqSohbkQNHdvGfvoM6TvHmKJWgmGDZFQoL7ED7T",
  "8xMpUMtxbfwek9ABzXswKd7R1ma5cFvwcDRCCdBzBqxfG529KoTTjnU",
  "8Gs4a6YgiMVV4bf61PYXBpuU2hyZQ16ksW65p9itXTRbbWBc6Ly6NKu",
  "4QtoHDBP19Xys5uie8ajmnfJVCu4triScu814GqaRS31ZzDGK9gyjiS",
  "C8YwbCUemrZRuYFTwLpBbysRKBknUsEJktigN4p3cXMDUViJCkSRtk7",
  "9bHQ7SRDBEtWN9DiQjGgDEXvxfHaQGCfQ6mXQFjWyAhWGQHjjKeQhjF",
  "BdFHkxvDPAPXKBCqmTeWFebHxFuB7Q4hzE4UkSgYGuTEQbPuNmwRdbX",
  "2NovvQAPyQib5ir2UefwHfsmi5SZV4aFEUgnDmMsVQgux9X2meEgxXo",
  "B3BqZGRzn5wxyvAMxjKft3sKUycYsyWwcTbdQAvnSAyqTcRxRnoJwWc",
  "BTrb5MREdYRQ9TDsHWPjdmcfBP27MexLdFiZ3yMi5UMyZ5X1T9jcMQ2",
]);
