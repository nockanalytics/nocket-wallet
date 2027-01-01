export type VaultErrorCode =
  | "vault_already_exists"
  | "vault_not_found"
  | "vault_locked"
  | "weak_password"
  | "invalid_mnemonic"
  | "invalid_password_or_corrupt_vault"
  | "invalid_digest"
  | "invalid_account"
  | "invalid_settings"
  | "storage_unavailable"
  | "wasm_error";

export class VaultError extends Error {
  readonly code: VaultErrorCode;

  constructor(code: VaultErrorCode, message: string) {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}
