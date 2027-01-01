# Nocket Wallet

Open-source Chrome MV3 RPC-private Nockchain v1 wallet built with a strict pure-kernel / thin-vane architecture.

## Architecture

- `src/kernel/`: Pure, deterministic TypeScript domain kernel (zero DOM, Chrome APIs, `fetch`, WASM, or wall-clock reads; exact `BigInt` nicks and block heights everywhere).
- `src/vault/`: Thin cryptographic and storage vane (BIP-39 mnemonic creation/import, SLIP-10 / Cheetah v1 PKH and first-name derivation via `@nockbox/iris-sdk/wasm`, WebCrypto PBKDF2-SHA256 + AES-256-GCM encrypted vault with AAD, auto-lock, and per-account FIFO async mutex).
- `manifest.json`: Strict MV3 CSP (`script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'self'`) and minimal permissions (`storage`, `alarms`, `sidePanel`, `offscreen`).

## Development

```bash
pnpm install
pnpm run check
```

## License

Dual-licensed under MIT OR Apache-2.0.
