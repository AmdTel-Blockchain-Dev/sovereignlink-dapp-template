import type { BackupStore } from "../storage.ts";

export type ProviderPutResult = {
  ref?: string;
  source: BackupStore;
  durable: boolean;
  status: "ok" | "degraded";
  response?: {
    attempted: number;
    accepted: number;
    relays: Array<{
      relay: string;
      status: "accepted" | "rejected" | "no response";
      message?: string;
    }>;
  };
};

// Providers only ever receive ciphertext, so none of them has to be trusted with plaintext.
export type StorageProvider = {
  id: string;
  label: string;
  put(ciphertext: string): Promise<ProviderPutResult>;
  get(ref: string): Promise<string>;
};
