export type SovereignProfile = {
  did: string;
  alias: string;
  bio?: string;
  avatarCid?: string;
  ipfsCid?: string;
  vaultTier?: "local" | "shielded";
  lastCommitment?: string;
  lastUpgradeTx?: string;
  lastUpgradeStatus?: string;
  profileVersion?: number;
  updatedAt?: number;
  revisionHash?: string;
  parentRevisionHash?: string | null;
  revisionHistory?: string[];
  createdAt: number;
};

type VaultRecord = { id: string; ciphertext: string; walletKeyB64: string };
export type BackupStore = "ipfs" | "local" | "temporary" | "nostr";

export type BackupSnapshotMetadata = {
  source: BackupStore;
  provider?: string;
  cid?: string;
  response?: {
    attempted: number;
    accepted: number;
    relays: Array<{
      relay: string;
      status: "accepted" | "rejected" | "no response";
      message?: string;
    }>;
  };
  ciphertextHash: string;
  profileVersion: number;
  updatedAt: number;
  durable: boolean;
  status: "ok" | "degraded";
};

type BackupIndexRecord = {
  id: string;
  preferredSource: BackupStore;
  lastSyncedAt: number;
  snapshots: BackupSnapshotMetadata[];
};

type LocalBackupRecord = {
  id: string;
  ciphertext: string;
  walletKeyB64: string;
  metadata: BackupSnapshotMetadata;
};

const DB_NAME = "sovereignlink-vault";
const STORE = "profiles";

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  // Copy into a fresh ArrayBuffer to satisfy strict Web Crypto BufferSource typing.
  const normalized = new Uint8Array(bytes.byteLength);
  normalized.set(bytes);
  return normalized.buffer;
}

async function deriveAesKey(walletPublicKey: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(walletPublicKey),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: new TextEncoder().encode(`${DB_NAME}:${STORE}`),
      iterations: 120_000,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function hashString(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return toHex(digest);
}

function revisionContent(profile: SovereignProfile, parentRevisionHash: string | null): string {
  return JSON.stringify({
    parentRevisionHash,
    did: profile.did,
    alias: profile.alias,
    bio: profile.bio ?? "",
    avatarCid: profile.avatarCid ?? "",
    vaultTier: profile.vaultTier ?? "local",
    lastCommitment: profile.lastCommitment ?? "",
    lastUpgradeTx: profile.lastUpgradeTx ?? "",
    lastUpgradeStatus: profile.lastUpgradeStatus ?? "",
    createdAt: profile.createdAt,
  });
}

export async function ensureProfileRevision(profile: SovereignProfile): Promise<SovereignProfile> {
  let parentRevisionHash = profile.parentRevisionHash ?? null;
  let revisionHistory = profile.revisionHistory ?? [];
  let expectedRevisionHash = await hashString(revisionContent(profile, parentRevisionHash));
  if (profile.revisionHash && profile.revisionHash !== expectedRevisionHash) {
    parentRevisionHash = null;
    revisionHistory = [];
    expectedRevisionHash = await hashString(revisionContent(profile, null));
  }
  return {
    ...profile,
    profileVersion: profile.profileVersion ?? 1,
    revisionHash: expectedRevisionHash,
    parentRevisionHash,
    revisionHistory,
  };
}

export async function createNextProfileRevision(
  profile: SovereignProfile,
  additionalAncestors: string[] = [],
): Promise<SovereignProfile> {
  const currentRevisionHash =
    profile.revisionHash ??
    (await hashString(revisionContent(profile, profile.parentRevisionHash ?? null)));
  const next: SovereignProfile = {
    ...profile,
    profileVersion: (profile.profileVersion ?? 0) + 1,
    updatedAt: Date.now(),
    parentRevisionHash: currentRevisionHash,
    revisionHistory: [...new Set([
      ...(profile.revisionHistory ?? []),
      ...additionalAncestors,
      currentRevisionHash,
    ])].slice(-64),
    revisionHash: undefined,
  };
  next.revisionHash = await hashString(revisionContent(next, next.parentRevisionHash ?? null));
  return next;
}

export async function encrypt(data: unknown, key: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(key);
  const plain = new TextEncoder().encode(JSON.stringify(data));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plain),
  );
  return `${toBase64(iv)}.${toBase64(sealed)}`;
}

export async function decrypt(ciphertext: string, key: Uint8Array): Promise<unknown> {
  const [ivB64, bodyB64] = ciphertext.split(".");
  if (!ivB64 || !bodyB64) throw new Error("Invalid ciphertext format");
  const aesKey = await deriveAesKey(key);
  const opened = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(fromBase64(ivB64)) },
    aesKey,
    toArrayBuffer(fromBase64(bodyB64)),
  );
  return JSON.parse(new TextDecoder().decode(opened));
}

async function getDb(): Promise<IDBDatabase | null> {
  // Sovereignty/privacy: data is sealed client-side before persistence; IndexedDB only stores ciphertext.
  if (typeof window === "undefined") return null;
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

export async function saveProfile(
  data: SovereignProfile & { walletPublicKey: Uint8Array },
): Promise<undefined | null> {
  const db = await getDb();
  if (!db) return null;
  const { walletPublicKey, ...profile } = data;
  const base = {
    ciphertext: await encrypt(profile, walletPublicKey),
    walletKeyB64: toBase64(walletPublicKey),
  };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    // "me" is the active-wallet pointer; profile:<did> keeps each wallet's data separate.
    tx.objectStore(STORE).put({ id: "me", ...base } satisfies VaultRecord);
    tx.objectStore(STORE).put({ id: `profile:${profile.did}`, ...base } satisfies VaultRecord);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
  });
}

export async function loadProfileByDid(did: string): Promise<SovereignProfile | null> {
  const db = await getDb();
  if (!db) return null;
  const read = (id: string) =>
    new Promise<VaultRecord | undefined>((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(id);
      req.onsuccess = () => resolve(req.result as VaultRecord | undefined);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
    });
  const record = await read(`profile:${did}`);
  if (record) {
    return (await decrypt(record.ciphertext, fromBase64(record.walletKeyB64))) as SovereignProfile;
  }
  // Legacy single-record vault written before per-DID storage.
  const legacy = await loadProfile();
  return legacy?.did === did ? legacy : null;
}

export async function loadProfile(): Promise<SovereignProfile | null> {
  const db = await getDb();
  if (!db) return null;
  const record = await new Promise<VaultRecord | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get("me");
    req.onsuccess = () => resolve(req.result as VaultRecord | undefined);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
  });
  if (!record) return null;
  return (await decrypt(record.ciphertext, fromBase64(record.walletKeyB64))) as SovereignProfile;
}

export async function getStoredWalletKey(): Promise<Uint8Array | null> {
  const db = await getDb();
  if (!db) return null;
  const record = await new Promise<VaultRecord | undefined>((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get("me");
    req.onsuccess = () => resolve(req.result as VaultRecord | undefined);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
  });
  return record?.walletKeyB64 ? fromBase64(record.walletKeyB64) : null;
}

export async function createEncryptedProfileSnapshot(
  profile: SovereignProfile,
  walletPublicKey: Uint8Array,
): Promise<{ ciphertext: string; ciphertextHash: string }> {
  const snapshotProfile: SovereignProfile = {
    ...profile,
    ipfsCid: undefined,
  };
  const ciphertext = await encrypt(snapshotProfile, walletPublicKey);
  return { ciphertext, ciphertextHash: await hashString(ciphertext) };
}

// Backups are scoped to the active wallet's DID so wallets never overwrite each other.
async function backupRecordId(prefix: "backup-local" | "backup-index"): Promise<string | null> {
  const active = await loadProfile();
  return active ? `${prefix}:${active.did}` : null;
}

export async function saveLocalBackupSnapshot(input: {
  ciphertext: string;
  walletPublicKey: Uint8Array;
  metadata: BackupSnapshotMetadata;
}): Promise<undefined | null> {
  const db = await getDb();
  const id = await backupRecordId("backup-local");
  if (!db || !id) return null;
  const record: LocalBackupRecord = {
    id,
    ciphertext: input.ciphertext,
    walletKeyB64: toBase64(input.walletPublicKey),
    metadata: input.metadata,
  };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
  });
}

export async function loadLocalBackupSnapshot(): Promise<
  | {
      profile: SovereignProfile;
      metadata: BackupSnapshotMetadata;
    }
  | null
> {
  const db = await getDb();
  const id = await backupRecordId("backup-local");
  if (!db || !id) return null;
  const record = await new Promise<LocalBackupRecord | undefined>((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result as LocalBackupRecord | undefined);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
  });
  if (!record) return null;
  const walletKey = fromBase64(record.walletKeyB64);
  const profile = (await decrypt(record.ciphertext, walletKey)) as SovereignProfile;
  return { profile, metadata: record.metadata };
}

export async function loadBackupIndex(): Promise<BackupIndexRecord | null> {
  const db = await getDb();
  const id = await backupRecordId("backup-index");
  if (!db || !id) return null;
  const record = await new Promise<BackupIndexRecord | undefined>((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result as BackupIndexRecord | undefined);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
  });
  return record ?? null;
}

export async function saveBackupIndex(input: {
  preferredSource: BackupStore;
  snapshots: BackupSnapshotMetadata[];
  lastSyncedAt: number;
}): Promise<undefined | null> {
  const db = await getDb();
  const id = await backupRecordId("backup-index");
  if (!db || !id) return null;
  const record: BackupIndexRecord = {
    id,
    preferredSource: input.preferredSource,
    snapshots: input.snapshots,
    lastSyncedAt: input.lastSyncedAt,
  };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
  });
}

export async function clearProfile(): Promise<undefined | null> {
  const db = await getDb();
  if (!db) return null;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete("me");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
  });
}
