import type { BackupStore } from "../storage.ts";

export type ProviderPutResult = {
  ref: string;
  source: BackupStore;
  durable: boolean;
  status: "ok" | "degraded";
};

// Providers only ever receive ciphertext, so none of them has to be trusted with plaintext.
export type StorageProvider = {
  id: string;
  label: string;
  put(ciphertext: string): Promise<ProviderPutResult>;
  get(ref: string): Promise<string>;
};
