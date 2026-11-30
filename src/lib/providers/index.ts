import { ipfsProvider } from "./ipfs.ts";
import { nostrProvider } from "./nostr.ts";
import type { StorageProvider } from "./types.ts";

// Remote providers in priority order; the local IndexedDB copy is always kept separately.
export const providers: StorageProvider[] = [ipfsProvider, nostrProvider];
