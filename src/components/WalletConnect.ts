import { css, html, LitElement } from "lit";
import { hexToBech32Address } from "../lib/bech32.ts";
import { syncProfileBackups } from "../lib/backup.ts";
import { recoverNostrBackup } from "../lib/providers/nostr.ts";
import type { SovereignProfile } from "../lib/storage.ts";
import {
  createNextProfileRevision,
  decrypt,
  encrypt,
  ensureProfileRevision,
  loadProfile,
  loadProfileByDid,
  saveProfile,
} from "../lib/storage.ts";

type Cip30Provider = {
  enable: () => Promise<unknown>;
};

type Cip30EnabledApi = {
  getChangeAddress?: () => Promise<string>;
  getUsedAddresses?: () => Promise<string[]>;
  getUnusedAddresses?: () => Promise<string[]>;
  getRewardAddresses?: () => Promise<string[]>;
  getPubKey?: () => Promise<string>;
  signData?: (address: string, payloadHex: string) => Promise<{ signature: string; key: string }>;
};

type CardanoWindow = Window & {
  cardano?: Record<string, Cip30Provider | undefined>;
};

type SessionRecord = { id: "session"; ciphertext: string };
type ProfileRecord = { id: "me"; walletKeyB64: string };
const FORCE_LOGOUT_KEY = "sovereignlink-force-logout";
type ProfileConflictChoice = CustomEvent<{ source: "local" | "nostr" }>;

/**
 * WalletConnect – Lit island for connecting a Cardano wallet (Mesh SDK).
 * Swap the stub below for real Mesh SDK calls once the library is wired up.
 */
export class WalletConnect extends LitElement {
  static properties = {
    status: { type: String },
    walletName: { type: String },
    isConnecting: { type: Boolean },
    selectedWallet: { type: String },
    did: { type: String },
    sessionToken: { type: String },
    isLoggedIn: { type: Boolean },
    lastScanAt: { state: true },
    diagnosticsMessage: { state: true },
    detectedWallets: { state: true },
    profile: { state: true },
  };

  static override styles = css`
    :host {
      display: block;
    }
    .wallet-panel {
      display: grid;
      gap: var(--size-3);
      border: var(--border-size-1) solid var(--color-border);
      border-radius: var(--radius-3);
      background: var(--surface-2);
      padding: var(--size-4);
    }
    .wallet-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: var(--size-2);
      align-items: center;
    }
    .wallet-title {
      font-size: var(--font-size-2);
      font-weight: var(--font-weight-6);
      color: var(--color-text);
    }
    .wallet-status {
      font-size: var(--font-size-1);
      color: var(--color-text-muted);
    }
    .wallet-controls {
      display: grid;
      gap: var(--size-2);
    }
    .wallet-row {
      display: flex;
      flex-wrap: wrap;
      gap: var(--size-2);
      align-items: center;
    }
    label {
      font-size: var(--font-size-1);
      color: var(--color-text-muted);
    }
    select {
      border: var(--border-size-1) solid var(--color-border);
      border-radius: var(--radius-2);
      padding: var(--size-2);
      font: inherit;
      background: var(--surface-1);
      color: var(--color-text);
      min-inline-size: 14rem;
    }
    button {
      border: var(--border-size-1) solid var(--color-border);
      border-radius: var(--radius-2);
      padding: var(--size-2) var(--size-3);
      font: inherit;
      background: var(--surface-1);
      color: var(--color-text);
      cursor: pointer;
    }
    .primary {
      background: var(--color-brand);
      border-color: var(--color-brand-strong);
      color: var(--gray-0);
    }
    button:disabled,
    select:disabled {
      cursor: not-allowed;
      opacity: 0.65;
    }
    .wallet-meta {
      font-size: var(--font-size-0);
      color: var(--color-text-muted);
      overflow-wrap: anywhere;
    }
    details {
      border-block-start: var(--border-size-1) solid var(--color-border);
      padding-block-start: var(--size-2);
    }
    summary {
      cursor: pointer;
      color: var(--color-text-muted);
      font-size: var(--font-size-1);
    }
    .diagnostics {
      display: grid;
      gap: var(--size-2);
      margin-block-start: var(--size-2);
    }
    .diagnostics-output {
      margin: 0;
      padding: var(--size-2);
      border-radius: var(--radius-2);
      background: var(--surface-1);
      color: var(--color-text-muted);
      font: var(--font-size-0) / var(--font-lineheight-3) var(--font-mono);
      overflow-wrap: anywhere;
      white-space: pre-wrap;
    }
    .diagnostics-actions {
      display: flex;
      flex-wrap: wrap;
      gap: var(--size-2);
    }
    .setup-guide {
      display: grid;
      gap: var(--size-2);
      padding-block-start: var(--size-2);
      border-block-start: var(--border-size-1) solid var(--color-border);
    }
    .setup-guide p {
      margin: 0;
      color: var(--color-text-muted);
      font-size: var(--font-size-1);
      line-height: var(--font-lineheight-3);
    }
    .setup-guide a {
      color: var(--color-brand-strong);
      font-weight: var(--font-weight-6);
    }
    @media (width <= 48rem) {
      .wallet-panel {
        padding: var(--size-3);
      }
      .wallet-row {
        flex-direction: column;
        align-items: stretch;
      }
      select,
      button {
        inline-size: 100%;
      }
    }
  `;

  declare status: string;
  declare walletName: string;
  declare isConnecting: boolean;
  declare selectedWallet: string;
  declare did: string;
  declare sessionToken: string | null;
  declare isLoggedIn: boolean;
  declare lastScanAt: number;
  declare diagnosticsMessage: string;
  declare profile: SovereignProfile | null;
  declare detectedWallets: string[];
  private _walletScanTimer: number | undefined;
  private _verificationKey: Uint8Array | null = null;
  private _conflictRemoteProfile: SovereignProfile | null = null;

  private readonly _handleConnectClick = () => {
    void this._connect(this.isLoggedIn && !!this.sessionToken);
  };

  private readonly _handleWalletChange = (event: Event) => {
    const select = event.currentTarget as HTMLSelectElement;
    this.selectedWallet = select.value;
    this.status = this.selectedWallet ? "Ready to connect" : "Select a wallet";
  };

  private readonly _handleRefreshClick = () => {
    this._scanForWallets();
  };

  private readonly _handleCopyDiagnosticsClick = () => {
    void this._copyDiagnostics();
  };

  private readonly _handleLogoutRequested = () => {
    void this.logout();
  };

  private readonly _handleProfileConflictChoice = (event: Event) => {
    void this._resolveProfileConflict((event as ProfileConflictChoice).detail?.source);
  };

  private readonly _handleProfileVerificationRetry = () => {
    if (this.profile && this._verificationKey) {
      void this._verifyProfileWithNostr(this.profile, this._verificationKey);
    }
  };

  constructor() {
    super();
    this.status = "Disconnected";
    this.walletName = "";
    this.isConnecting = false;
    this.selectedWallet = "";
    this.did = "";
    this.sessionToken = null;
    this.isLoggedIn = false;
    this.lastScanAt = 0;
    this.diagnosticsMessage = "";
    this.profile = null;
    this.detectedWallets = [];
  }

  private _fromBase64(value: string): Uint8Array {
    return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  }

  private async _getDb(): Promise<IDBDatabase | null> {
    if (typeof window === "undefined") return null;
    return new Promise((resolve, reject) => {
      const req = indexedDB.open("sovereignlink-vault", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("profiles", { keyPath: "id" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    });
  }

  private async _getStoredWalletKey(): Promise<Uint8Array | null> {
    const db = await this._getDb();
    if (!db) return null;
    const record = await new Promise<ProfileRecord | undefined>((resolve, reject) => {
      const req = db.transaction("profiles", "readonly").objectStore("profiles").get("me");
      req.onsuccess = () => resolve(req.result as ProfileRecord | undefined);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
    });
    return record?.walletKeyB64 ? this._fromBase64(record.walletKeyB64) : null;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.status = "Scanning for wallets...";
    this._scanForWallets();

    if (typeof window !== "undefined") {
      window.addEventListener("focus", this._scanForWallets);
      window.addEventListener("load", this._scanForWallets);
    }
  }

  override firstUpdated() {
    const button = this.shadowRoot?.getElementById("connect-wallet-button");
    const select = this.shadowRoot?.getElementById("wallet-select");
    const refreshButton = this.shadowRoot?.getElementById("refresh-wallets-button");
    const diagnosticsScanButton = this.shadowRoot?.getElementById("diagnostics-scan-button");
    const diagnosticsCopyButton = this.shadowRoot?.getElementById("diagnostics-copy-button");
    if (button instanceof HTMLButtonElement) {
      button.addEventListener("click", this._handleConnectClick);
    }

    if (select instanceof HTMLSelectElement) {
      select.addEventListener("change", this._handleWalletChange);
    }

    if (refreshButton instanceof HTMLButtonElement) {
      refreshButton.addEventListener("click", this._handleRefreshClick);
    }
    if (diagnosticsScanButton instanceof HTMLButtonElement) {
      diagnosticsScanButton.addEventListener("click", this._handleRefreshClick);
    }
    if (diagnosticsCopyButton instanceof HTMLButtonElement) {
      diagnosticsCopyButton.addEventListener("click", this._handleCopyDiagnosticsClick);
    }

    if (typeof window !== "undefined") {
      window.setTimeout(() => this._scanForWallets(), 300);
      window.setTimeout(() => this._scanForWallets(), 1000);
      this._walletScanTimer = window.setInterval(() => {
        if (this.detectedWallets.length > 0) {
          if (this._walletScanTimer !== undefined) {
            window.clearInterval(this._walletScanTimer);
            this._walletScanTimer = undefined;
          }
          return;
        }

        this._scanForWallets();
      }, 1500);
      window.addEventListener("logout-requested", this._handleLogoutRequested);
      window.addEventListener("profile-conflict-choice", this._handleProfileConflictChoice);
      window.addEventListener("profile-verification-retry", this._handleProfileVerificationRetry);
    }

    void this.validateSession();
  }

  override disconnectedCallback() {
    const button = this.shadowRoot?.getElementById("connect-wallet-button");
    const select = this.shadowRoot?.getElementById("wallet-select");
    const refreshButton = this.shadowRoot?.getElementById("refresh-wallets-button");
    const diagnosticsScanButton = this.shadowRoot?.getElementById("diagnostics-scan-button");
    const diagnosticsCopyButton = this.shadowRoot?.getElementById("diagnostics-copy-button");
    if (button instanceof HTMLButtonElement) {
      button.removeEventListener("click", this._handleConnectClick);
    }

    if (select instanceof HTMLSelectElement) {
      select.removeEventListener("change", this._handleWalletChange);
    }

    if (refreshButton instanceof HTMLButtonElement) {
      refreshButton.removeEventListener("click", this._handleRefreshClick);
    }
    if (diagnosticsScanButton instanceof HTMLButtonElement) {
      diagnosticsScanButton.removeEventListener("click", this._handleRefreshClick);
    }
    if (diagnosticsCopyButton instanceof HTMLButtonElement) {
      diagnosticsCopyButton.removeEventListener("click", this._handleCopyDiagnosticsClick);
    }

    if (typeof window !== "undefined") {
      window.removeEventListener("focus", this._scanForWallets);
      window.removeEventListener("load", this._scanForWallets);
      window.removeEventListener("logout-requested", this._handleLogoutRequested);
      window.removeEventListener("profile-conflict-choice", this._handleProfileConflictChoice);
      window.removeEventListener("profile-verification-retry", this._handleProfileVerificationRetry);
      if (this._walletScanTimer !== undefined) {
        window.clearInterval(this._walletScanTimer);
        this._walletScanTimer = undefined;
      }
    }

    super.disconnectedCallback();
  }

  private get _providers(): Record<string, Cip30Provider | undefined> {
    if (typeof window === "undefined") {
      return {};
    }

    return (window as CardanoWindow).cardano ?? {};
  }

  private get _availableWallets(): string[] {
    return Object.keys(this._providers).filter(
      (name) => typeof this._providers[name]?.enable === "function",
    );
  }

  private _scanForWallets = () => {
    const wallets = this._availableWallets;

    this.detectedWallets = wallets;
    this.lastScanAt = Date.now();

    if (!wallets.length) {
      this.selectedWallet = "";
      this.status = "No CIP-30 wallet detected";
      return;
    }

    if (!wallets.includes(this.selectedWallet)) {
      this.selectedWallet = wallets[0] ?? "";
    }

    if (!this.walletName) {
      this.status = this.selectedWallet ? "Ready to connect" : "Select a wallet";
    }

  };

  private get _diagnosticsReport(): string {
    if (typeof window === "undefined") return "Browser diagnostics unavailable during server rendering.";
    const wallets = this._availableWallets;
    const injected = Object.keys(this._providers);
    const secure = window.isSecureContext;
    const context = /android/i.test(navigator.userAgent)
      ? "Android"
      : /iphone|ipad|ipod/i.test(navigator.userAgent)
        ? "iOS"
        : "Desktop or other device";
    return [
      "SovereignLink wallet diagnostics",
      `Device: ${context}`,
      `Browser: ${navigator.userAgent}`,
      `Page origin: ${window.location.origin}`,
      `Secure context: ${secure ? "yes" : "no"}`,
      `Injected Cardano keys: ${injected.length ? injected.join(", ") : "none"}`,
      `CIP-30 providers: ${wallets.length ? wallets.join(", ") : "none detected"}`,
      `Last scan: ${this.lastScanAt ? new Date(this.lastScanAt).toISOString() : "not scanned"}`,
      "Wallet addresses, signatures, keys and profile data are not included.",
    ].join("\n");
  }

  private async _copyDiagnostics(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this._diagnosticsReport);
      this.diagnosticsMessage = "Diagnostics copied. It contains no wallet addresses or secrets.";
    } catch {
      this.diagnosticsMessage = "Copy was blocked by the browser. Open diagnostics and select the report text.";
    }
  }

  private async _connect(forceVerify = false) {
    if (!forceVerify && (await this.validateSession())) {
      this.status = "Logged in";
      return;
    }
    if (this.isConnecting) {
      return;
    }
    this.isConnecting = true;
    this.status = "Connecting...";

    const wallets = this._availableWallets;
    this.detectedWallets = wallets;
    if (!wallets.length) {
      this.status = "No CIP-30 wallet detected";
      this.isConnecting = false;
      return;
    }

    const selected = this.selectedWallet || wallets[0];
    const provider = this._providers[selected];
    if (!provider) {
      this.status = "Wallet provider unavailable";
      this.isConnecting = false;
      return;
    }

    try {
      const api = (await provider.enable()) as Cip30EnabledApi;
      this.walletName = selected;

      if (typeof window === "undefined") {
        this.status = "Connected";
        return;
      }

      // Sovereignty: DID is derived client-side from wallet-controlled data, with no central authority.
      const walletSource =
        (typeof api.getPubKey === "function" && (await api.getPubKey())) ||
        (typeof api.getChangeAddress === "function" && (await api.getChangeAddress())) ||
        `${selected}-${Date.now()}`;
      const hashBytes = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(walletSource)),
      );
      const pubKeyHash = Array.from(hashBytes, (b) => b.toString(16).padStart(2, "0")).join("");
      const did = `did:midnight:${selected.toLowerCase()}-${pubKeyHash.slice(0, 16)}`;
      const defaultProfile: SovereignProfile = {
        did,
        alias: this.walletName || "Sovereign User",
        bio: "",
        avatarCid: "",
        createdAt: Date.now(),
      };

      const existingProfile = await loadProfileByDid(did);
      const vaultKey = await this._deriveVaultKey(api, did);
      let recoveredProfile: SovereignProfile | null = null;
      let profileSource = existingProfile ? "local IndexedDB" : "new profile";
      if (!existingProfile) {
        this.status = "Searching Nostr for a wallet backup...";
        const ciphertext = await recoverNostrBackup(vaultKey);
        if (ciphertext) {
          const restored = (await decrypt(ciphertext, vaultKey)) as SovereignProfile;
          if (restored.did !== did) throw new Error("Nostr backup belongs to a different wallet identity");
          recoveredProfile = restored;
          profileSource = "Nostr relay";
        }
      }
      const profileToPersist = await ensureProfileRevision(
        existingProfile ?? recoveredProfile ?? defaultProfile,
      );

      // Privacy + zero-cost Tier 0: encrypted local profile/session, no transaction or funds required.
      // Re-saving under the signature-derived key migrates records written with the old public-data key.
      await saveProfile({ ...profileToPersist, walletPublicKey: vaultKey });
      const profile = await loadProfile();
      if (!profile) throw new Error("Unable to load the active profile after saving it");
      this.did = did;
      this.profile = profile;
      this._verificationKey = vaultKey;
      await this.createSessionToken(this.did);
      if (typeof window !== "undefined") {
        window.localStorage.removeItem(FORCE_LOGOUT_KEY);
      }
      this.isLoggedIn = true;
      this.status = "Verifying profile with Nostr...";
      this.dispatchEvent(
        new CustomEvent("wallet-connected", {
          detail: { wallet: selected },
          bubbles: true,
          composed: true,
        }),
      );
      this.dispatchEvent(
        new CustomEvent("profile-ready", {
          detail: { did, profile, verified: false },
          bubbles: true,
          composed: true,
        }),
      );
      await this._verifyProfileWithNostr(profileToPersist, vaultKey, profileSource);
    } catch (error) {
      console.error("[WalletConnect] Connection rejected:", error);
      this.status = error instanceof Error ? error.message : "Connection rejected";
    } finally {
      this.isConnecting = false;
    }
  }

  private _emitProfileVerification(detail: {
    state: "verified" | "verifying" | "unavailable" | "conflict";
    profile?: SovereignProfile;
    remoteProfile?: SovereignProfile;
    message?: string;
  }): void {
    this.dispatchEvent(
      new CustomEvent("profile-verification", {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private async _finishProfileVerification(
    profile: SovereignProfile,
    source: string,
  ): Promise<void> {
    if (!this._verificationKey) throw new Error("Wallet key unavailable after profile verification");
    await saveProfile({ ...profile, walletPublicKey: this._verificationKey });
    this.profile = profile;
    this.status = "Connected";
    this._conflictRemoteProfile = null;
    this._emitProfileVerification({ state: "verified", profile });
    try {
      const backup = await syncProfileBackups(profile);
      this.dispatchEvent(
        new CustomEvent("backup-status-updated", {
          detail: { backup: backup.status },
          bubbles: true,
          composed: true,
        }),
      );
    } catch (error) {
      console.warn("[WalletConnect] Profile verified; backup sync failed", error);
    }
    console.info("[WalletConnect] Profile verified", {
      wallet: this.walletName,
      source,
      revision: profile.revisionHash,
    });
  }

  private async _verifyProfileWithNostr(
    localProfile: SovereignProfile,
    vaultKey: Uint8Array,
    localSource = "local IndexedDB",
  ): Promise<void> {
    this._verificationKey = vaultKey;
    this.status = "Verifying profile with Nostr...";
    this._emitProfileVerification({ state: "verifying", profile: localProfile });
    try {
      const local = await ensureProfileRevision(localProfile);
      const ciphertext = await recoverNostrBackup(vaultKey);
      if (!ciphertext) {
        await this._finishProfileVerification(local, localSource);
        return;
      }

      const remote = await ensureProfileRevision((await decrypt(ciphertext, vaultKey)) as SovereignProfile);
      if (remote.did !== local.did) throw new Error("Nostr backup belongs to a different wallet identity");
      if (remote.revisionHash === local.revisionHash) {
        await this._finishProfileVerification(local, localSource);
      } else if (
        remote.parentRevisionHash === local.revisionHash ||
        remote.revisionHistory?.includes(local.revisionHash ?? "")
      ) {
        await this._finishProfileVerification(remote, "newer Nostr revision");
      } else if (
        local.parentRevisionHash === remote.revisionHash ||
        local.revisionHistory?.includes(remote.revisionHash ?? "")
      ) {
        await this._finishProfileVerification(local, "newer local revision");
      } else {
        this.profile = local;
        this._conflictRemoteProfile = remote;
        this.status = "Profile revisions conflict";
        this._emitProfileVerification({
          state: "conflict",
          profile: local,
          remoteProfile: remote,
          message: "Local and Nostr revisions have separate histories.",
        });
      }
    } catch (error) {
      this.status = "Profile loaded; Nostr verification unavailable";
      this._emitProfileVerification({
        state: "unavailable",
        profile: localProfile,
        message: error instanceof Error ? error.message : "Unable to verify Nostr backup",
      });
    }
  }

  private async _resolveProfileConflict(source?: "local" | "nostr"): Promise<void> {
    if (!source || !this.profile || !this._conflictRemoteProfile || !this._verificationKey) return;
    const remote = this._conflictRemoteProfile;
    const selected = source === "nostr" ? remote : this.profile;
    const other = source === "nostr" ? this.profile : remote;
    const resolved = await createNextProfileRevision(
      selected,
      other.revisionHash ? [other.revisionHash] : [],
    );
    await this._finishProfileVerification(resolved, `conflict resolved using ${source}`);
    this.dispatchEvent(
      new CustomEvent("profile-conflict-resolved", {
        detail: { state: "verified", profile: resolved },
        bubbles: true,
        composed: true,
      }),
    );
  }

  // Ed25519 signatures are deterministic, so only this wallet can recreate the same key on any device.
  private async _deriveVaultKey(api: Cip30EnabledApi, did: string): Promise<Uint8Array> {
    if (typeof api.signData !== "function") {
      throw new Error("Wallet does not support signData; cannot derive a vault key");
    }
    // Reward address first: it is the most stable per wallet, and each address yields a different key.
    const candidates: string[] = [];
    const readers: Array<(() => Promise<string | string[]>) | undefined> = [
      api.getRewardAddresses,
      api.getUsedAddresses,
      api.getUnusedAddresses,
      api.getChangeAddress,
    ];
    for (const read of readers) {
      if (typeof read !== "function") continue;
      const result = await read.call(api).catch(() => null);
      for (const value of Array.isArray(result) ? result : [result]) {
        if (typeof value !== "string" || !value) continue;
        // Some wallets only accept bech32 in signData, so try it right after the hex form.
        for (const form of [value, hexToBech32Address(value)]) {
          if (form && !candidates.includes(form)) candidates.push(form);
        }
      }
    }
    if (!candidates.length) throw new Error("Wallet returned no address for key derivation");
    const challenge = new TextEncoder().encode(`sovereignlink:vault-key:v1:${did}`);
    const payloadHex = Array.from(challenge, (b) => b.toString(16).padStart(2, "0")).join("");
    let signature: string | null = null;
    let lastError: unknown;
    for (const address of candidates) {
      try {
        signature = (await api.signData(address, payloadHex)).signature;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!signature) {
      const info = (lastError as { info?: string } | undefined)?.info;
      throw lastError instanceof Error ? lastError : new Error(info ?? "signData failed");
    }
    return new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`vault-key:v1:${signature}`)),
    );
  }

  async createSessionToken(did: string): Promise<void> {
    if (typeof window === "undefined") return;
    const walletKey = await this._getStoredWalletKey();
    if (!walletKey) return;
    // Sovereignty: session token is client-side only, wallet-derived, and never sent to a server.
    // Privacy: encrypted with the same wallet-derived key as profile data; expires in 24h.
    const payload = { did, iat: Date.now(), exp: Date.now() + 24 * 60 * 60 * 1000 };
    const ciphertext = await encrypt(payload, walletKey);
    const db = await this._getDb();
    if (!db) return;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("profiles", "readwrite");
      tx.objectStore("profiles").put({ id: "session", ciphertext } as SessionRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
    });
    this.sessionToken = ciphertext;
  }

  async validateSession(): Promise<boolean> {
    if (typeof window === "undefined") return false;
    if (window.localStorage.getItem(FORCE_LOGOUT_KEY) === "1") {
      await this._clearSessionRecord();
      this.sessionToken = null;
      this.isLoggedIn = false;
      this.status = this.detectedWallets.length > 0 ? "Ready to connect" : "No CIP-30 wallet detected";
      return false;
    }
    const db = await this._getDb();
    if (!db) return false;
    const session = await new Promise<SessionRecord | undefined>((resolve, reject) => {
      const req = db.transaction("profiles", "readonly").objectStore("profiles").get("session");
      req.onsuccess = () => resolve(req.result as SessionRecord | undefined);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
    });
    if (!session?.ciphertext) return false;
    const walletKey = await this._getStoredWalletKey();
    if (!walletKey) return false;
    try {
      const payload = (await decrypt(session.ciphertext, walletKey)) as {
        did: string;
        exp: number;
      };
      if (payload.exp <= Date.now()) throw new Error("Session expired");
      const profile = await loadProfile();
      if (!profile) throw new Error("No profile for session");
      if (profile.did !== payload.did) throw new Error("Session DID does not match the active profile");
      // Persistence: encrypted token survives reloads; wallet re-enable only needed after expiry/logout.
      this.sessionToken = session.ciphertext;
      this.did = payload.did;
      this.profile = profile;
      this._verificationKey = walletKey;
      this.isLoggedIn = true;
      this.status = "Verifying profile with Nostr...";
      this.dispatchEvent(
        new CustomEvent("wallet-connected", {
          detail: { wallet: this.walletName || this.selectedWallet || "session" },
          bubbles: true,
          composed: true,
        }),
      );
      this.dispatchEvent(
        new CustomEvent("profile-ready", {
          detail: { did: payload.did, profile, verified: false },
          bubbles: true,
          composed: true,
        }),
      );
      await this._verifyProfileWithNostr(profile, walletKey, "local IndexedDB session");
      return true;
    } catch {
      await this._clearSessionRecord();
      this.sessionToken = null;
      this.isLoggedIn = false;
      this.status = this.detectedWallets.length > 0 ? "Ready to connect" : "No CIP-30 wallet detected";
      return false;
    }
  }

  private async _clearSessionRecord(): Promise<void> {
    const db = await this._getDb();
    if (!db) return;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("profiles", "readwrite");
      tx.objectStore("profiles").delete("session");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
    });
  }

  async logout(): Promise<void> {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(FORCE_LOGOUT_KEY, "1");
    // Logout: clear session state only; encrypted sovereign profile remains local for next wallet login.
    await this._clearSessionRecord();
    this.did = "";
    this.profile = null;
    this.sessionToken = null;
    this.isLoggedIn = false;
    this._verificationKey = null;
    this._conflictRemoteProfile = null;
    this.walletName = "";
    this.status = this.detectedWallets.length > 0 ? "Ready to connect" : "Disconnected";
    this.dispatchEvent(
      new CustomEvent("wallet-disconnected", {
        bubbles: true,
        composed: true,
      }),
    );
  }

  override render() {
    const wallets = this.detectedWallets;

    return html`
      <section class="wallet-panel">
        <div class="wallet-header">
          <p class="wallet-title">Wallet Status</p>
          <p class="wallet-status">${this.status}${this.walletName ? ` (${this.walletName})` : ""}</p>
        </div>

        <div class="wallet-controls">
          <label for="wallet-select">Wallet Provider</label>
          <div class="wallet-row">
            <select
              id="wallet-select"
              ?disabled=${this.isConnecting || wallets.length === 0 || this.isLoggedIn}
              .value=${this.selectedWallet}
            >
              ${
                wallets.length
                  ? wallets.map((wallet) => html`<option value=${wallet}>${wallet}</option>`)
                  : html`<option value="">No wallets detected</option>`
              }
            </select>

            <button
              class="primary"
              id="connect-wallet-button"
              ?hidden=${this.isLoggedIn}
              ?disabled=${this.isConnecting || wallets.length === 0 || this.isLoggedIn}
            >
              ${this.isConnecting ? "Connecting..." : "Connect Wallet"}
            </button>

            <button id="refresh-wallets-button" type="button" ?disabled=${this.isConnecting}>
              Refresh
            </button>
          </div>
        </div>

        ${
          wallets.length === 0
            ? html`<section class="setup-guide" aria-labelledby="wallet-setup-title">
              <p class="wallet-title" id="wallet-setup-title">No Cardano wallet detected</p>
              <p>This app connects through CIP-30, the Cardano wallet-to-dApp bridge. A wallet must inject a provider into this page; having a wallet app installed is not enough if you open the site in a regular browser tab.</p>
              <p><strong>Android:</strong> install <a href="https://eternl.io/" target="_blank" rel="noreferrer">Eternl</a> or <a href="https://vespr.xyz/download" target="_blank" rel="noreferrer">VESPR</a>, open this site from that wallet's built-in dApp browser, and keep Tailscale connected.</p>
              <p><strong>iPhone/iPad:</strong> use a Cardano wallet's built-in dApp browser, such as Eternl or VESPR, then open this same HTTPS site from inside the wallet.</p>
              <p><strong>Desktop Brave:</strong> Brave's built-in wallet is only usable here if it exposes a Cardano CIP-30 provider. You can keep using Brave and add the <a href="https://chromewebstore.google.com/detail/lace/gafhhkghbfjjkeiendhlofajokpaflmk" target="_blank" rel="noreferrer">Lace</a> or <a href="https://eternl.io/" target="_blank" rel="noreferrer">Eternl</a> browser extension; then refresh this page.</p>
              <p><strong>First time:</strong> create a Cardano wallet in the selected wallet app or extension and store its recovery phrase offline. Never enter the recovery phrase into this site. Basic profile login needs no ADA transaction; wallet connection and a separate message-signing approval are required.</p>
            </section>`
            : html``
        }

        <p class="wallet-meta">DID: ${this.did || "Not derived yet"}</p>
        <p class="wallet-meta">Alias: ${this.profile?.alias || "No profile loaded"}</p>
        <details>
          <summary>Device and wallet diagnostics</summary>
          <div class="diagnostics">
            <p class="diagnostics-output">${this._diagnosticsReport}</p>
            <div class="diagnostics-actions">
              <button id="diagnostics-scan-button" type="button">Scan for wallets</button>
              <button id="diagnostics-copy-button" type="button">Copy diagnostics</button>
            </div>
            ${this.diagnosticsMessage ? html`<p class="wallet-meta" role="status">${this.diagnosticsMessage}</p>` : html``}
          </div>
        </details>
      </section>
    `;
  }
}

if (!customElements.get("wallet-connect")) {
  customElements.define("wallet-connect", WalletConnect);
}

export default WalletConnect;
