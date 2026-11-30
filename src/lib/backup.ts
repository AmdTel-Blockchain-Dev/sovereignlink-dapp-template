import {
  createEncryptedProfileSnapshot,
  decrypt,
  getStoredWalletKey,
  loadBackupIndex,
  loadLocalBackupSnapshot,
  saveBackupIndex,
  saveLocalBackupSnapshot,
  type BackupSnapshotMetadata,
  type BackupStore,
  type SovereignProfile,
} from "./storage.ts";
import { providers } from "./providers/index.ts";

type BackupIndex = {
  preferredSource: BackupStore;
  lastSyncedAt: number;
  snapshots: BackupSnapshotMetadata[];
};

export type BackupStatus = {
  preferredSource: BackupStore;
  lastSyncedAt: number;
  snapshots: BackupSnapshotMetadata[];
  diverged: boolean;
};

export type BackupCandidate = {
  source: BackupStore;
  profile: SovereignProfile;
  metadata: BackupSnapshotMetadata;
};

export type BackupSyncResult = {
  preferredSource: BackupStore;
  status: BackupStatus;
  latestCid: string | null;
};

function makeProfileVersion(profile: SovereignProfile): number {
  return profile.profileVersion ?? 1;
}

// Snapshots written before providers existed have no provider id; temporary ones came from IPFS.
function ownerOf(item: BackupSnapshotMetadata): string {
  return item.provider ?? (item.source === "temporary" ? "ipfs" : item.source);
}

function getLatestSnapshot(
  snapshots: BackupSnapshotMetadata[],
  owner: string,
): BackupSnapshotMetadata | null {
  const sorted = snapshots
    .filter((item) => ownerOf(item) === owner)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return sorted[0] ?? null;
}

function hasDivergence(snapshots: BackupSnapshotMetadata[]): boolean {
  const local = getLatestSnapshot(snapshots, "local");
  if (!local) return false;
  return providers.some((provider) => {
    const remote = getLatestSnapshot(snapshots, provider.id);
    return (
      remote &&
      remote.source !== "temporary" &&
      remote.status === "ok" &&
      remote.ciphertextHash !== local.ciphertextHash
    );
  });
}

function mergeSnapshot(
  snapshots: BackupSnapshotMetadata[],
  incoming: BackupSnapshotMetadata,
): BackupSnapshotMetadata[] {
  const filtered = snapshots.filter(
    (item) => !(item.source === incoming.source && item.ciphertextHash === incoming.ciphertextHash),
  );
  return [...filtered, incoming].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12);
}

export async function getBackupStatus(): Promise<BackupStatus> {
  const index = await loadBackupIndex();
  const snapshots = index?.snapshots ?? [];
  return {
    preferredSource: index?.preferredSource ?? "local",
    lastSyncedAt: index?.lastSyncedAt ?? 0,
    snapshots,
    diverged: hasDivergence(snapshots),
  };
}

export async function syncProfileBackups(profile: SovereignProfile): Promise<BackupSyncResult> {
  const walletKey = await getStoredWalletKey();
  if (!walletKey) throw new Error("Wallet key unavailable for backup sync");

  const snapshot = await createEncryptedProfileSnapshot(profile, walletKey);
  const now = Date.now();
  const profileVersion = makeProfileVersion(profile);

  const index = ((await loadBackupIndex()) ?? {
    preferredSource: "local",
    lastSyncedAt: 0,
    snapshots: [],
  }) as BackupIndex;

  const localExisting = getLatestSnapshot(index.snapshots, "local");

  if (!localExisting || localExisting.ciphertextHash !== snapshot.ciphertextHash) {
    const localMeta: BackupSnapshotMetadata = {
      source: "local",
      ciphertextHash: snapshot.ciphertextHash,
      profileVersion,
      updatedAt: now,
      durable: true,
      status: "ok",
    };
    await saveLocalBackupSnapshot({
      ciphertext: snapshot.ciphertext,
      walletPublicKey: walletKey,
      metadata: localMeta,
    });
    index.snapshots = mergeSnapshot(index.snapshots, localMeta);
  }

  let latestCid: string | null = null;
  for (const provider of providers) {
    const existing = getLatestSnapshot(index.snapshots, provider.id);
    if (existing?.ciphertextHash === snapshot.ciphertextHash && existing.cid) {
      if (provider.id === "ipfs") latestCid = existing.cid;
      continue;
    }
    try {
      const put = await provider.put(snapshot.ciphertext);
      if (provider.id === "ipfs") latestCid = put.ref ?? null;
      index.snapshots = mergeSnapshot(index.snapshots, {
        source: put.source,
        provider: provider.id,
        cid: put.ref,
        response: put.response,
        ciphertextHash: snapshot.ciphertextHash,
        profileVersion,
        updatedAt: now,
        durable: put.durable,
        status: put.status,
      });
    } catch (error) {
      // One failing provider must not block the others; the local copy is already saved.
      console.warn(`[backup] ${provider.label} sync failed:`, error);
    }
  }

  const preferredSource: BackupStore =
    index.snapshots.find((item) => item.source !== "local" && item.durable && item.status === "ok")
      ?.source ?? "local";

  index.preferredSource = preferredSource;
  index.lastSyncedAt = now;
  await saveBackupIndex({
    preferredSource,
    snapshots: index.snapshots,
    lastSyncedAt: now,
  });

  const status: BackupStatus = {
    preferredSource,
    lastSyncedAt: now,
    snapshots: index.snapshots,
    diverged: hasDivergence(index.snapshots),
  };

  return { preferredSource, status, latestCid };
}

export async function getRestoreCandidates(): Promise<BackupCandidate[]> {
  const candidates: BackupCandidate[] = [];
  const local = await loadLocalBackupSnapshot();
  if (local) {
    candidates.push({
      source: "local",
      profile: local.profile,
      metadata: local.metadata,
    });
  }

  const index = await loadBackupIndex();
  const walletKey = await getStoredWalletKey();
  for (const provider of providers) {
    const latest = index ? getLatestSnapshot(index.snapshots, provider.id) : null;
    if (!latest?.cid || !walletKey) continue;
    try {
      const ciphertext = await provider.get(latest.cid);
      const profile = (await decrypt(ciphertext, walletKey)) as SovereignProfile;
      candidates.push({ source: latest.source, profile, metadata: latest });
    } catch {
      // Keep local restore available even when a provider is offline or its session cache is gone.
    }
  }

  return candidates;
}
