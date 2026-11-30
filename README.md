# SovereignLink - Minimal Astro + Lit + Midnight dApp Template

SovereignLink is a privacy-first starter dApp for sovereign identity and local encrypted profile storage.

- No backend server and no centralized auth provider
- Wallet-based identity derived in the browser
- Encrypted local profile/session storage by default
- Encrypted local, IPFS and experimental Nostr backup paths

**Prototype:** Do not rely on this application as the only copy of important data or use it for sensitive production data. Wallet-only recovery and multi-device conflict handling need further real-wallet testing.

This README is written for two audiences:

- Average users who want to understand what happens when they connect, refresh, and logout
- Developers/auditors who want exact storage and cryptography details

---

## Quick Start

1. Open this repository in GitHub Codespaces or local dev.
2. Install and run:

```bash
pnpm install
pnpm run dev
```

3. Open port 4321.
4. Install a CIP-30 wallet extension (for example Lace).
5. Click Connect Wallet.

---

## Local and Mobile Testing

For desktop testing without Tailscale, run `npm run dev` and open the localhost URL printed by Astro. A local Kubo node is optional; the application falls back to temporary session storage if the configured IPFS upload fails. Nostr verification still requires network access.

For a phone on the same LAN without Tailscale, run:

```bash
npm run dev -- --host 0.0.0.0 --port 4321
```

Open the network URL printed by Astro on the phone and allow the port through your firewall if necessary. This exposes the development server to the LAN. HTTP on a LAN IP is generally **not a secure context**: Web Crypto, wallet injection and clipboard access may not work. Use HTTPS for realistic wallet tests. Stop the server with `Ctrl+C`.

### Private HTTPS With Tailscale

1. Install Tailscale on the computer and phone and sign both into the same tailnet. On Manjaro, install the `tailscale` package, run `sudo systemctl enable --now tailscaled`, then `sudo tailscale up` and complete sign-in.
2. Enable MagicDNS and HTTPS certificates for the tailnet when prompted by Tailscale. Check the tailnet's access rules permit the phone to reach the computer. Serve is private to the tailnet; **do not use Funnel** for this test.
3. Configure `vite.server.allowedHosts` in `astro.config.mjs` with your own exact Tailscale hostname. The current example is specific to one developer's machine; replace it rather than allowing all hosts.
4. Start Astro on the computer, bound to localhost:

   ```bash
   npm run dev -- --host 127.0.0.1 --port 4322 --strictPort
   ```

5. In another terminal, enable the private proxy. Your installation may require `sudo` or a configured Tailscale operator:

   ```bash
   sudo tailscale serve --bg 4322
   tailscale serve status
   ```

6. On the phone, connect Tailscale and open the `https://<device>.<tailnet>.ts.net/` URL printed by Serve. In Wallet Status, expand **Device and wallet diagnostics** to check the secure context and detected providers. To connect, open the URL inside a mobile wallet's CIP-30-enabled dApp browser; HTTPS alone does not inject a wallet. Android and iOS wallet compatibility has not been fully tested. The app does not currently provide QR pairing.
7. When finished, stop the proxy and Astro separately:

   ```bash
   sudo tailscale serve --https=443 off
   tailscale serve status
   ```

   Press `Ctrl+C` in Astro's terminal. Turning off Serve does not disconnect Tailscale; disconnect the phone in its Tailscale app and use `sudo tailscale down` on the computer if desired. To stop the computer's daemon entirely, use `sudo systemctl stop tailscaled`; use `sudo systemctl disable --now tailscaled` only if you also want to disable automatic startup. These actions can affect other Tailscale uses.

An HTTPS Serve origin has its own browser storage, separate from localhost. It does not expose a local Kubo API: `127.0.0.1` in phone configuration means the phone, not the computer. Do not expose Kubo's administrative API publicly; remote IPFS access requires a separately secured setup and correct CORS/mixed-content handling.

### Local IPFS Setup

Install and initialize [Kubo](https://docs.ipfs.tech/install/command-line/) and run `ipfs daemon`. Set `PUBLIC_IPFS_API` to the node's API origin and `PUBLIC_IPFS_GATEWAY` to its gateway origin in ignored `.env.development`, then restart Astro. Defaults are commonly `http://127.0.0.1:5001` and `http://127.0.0.1:8080`, but check `ipfs config Addresses.API` and `ipfs config Addresses.Gateway` for your node's actual ports. Configure Kubo CORS for the exact browser origin, and restart the daemon after changing its configuration. Kubo's API is administrative: keep it bound to loopback and do not expose it directly to the LAN or internet.

## Login and Logout: Plain-English Flow

### Login (Connect Wallet)

1. You click Connect Wallet.
2. The app requests wallet access from the extension.
3. The app derives a wallet-provider-specific `did:midnight` identifier and requests a `signData` approval for its vault key. A different provider or signing address can produce a different identity or key; cross-wallet recovery is not guaranteed.
4. An existing local profile is shown read-only while Nostr is checked. With no local profile, the app queries Nostr before creating a new one.
5. The app compares revision hashes and ancestry. A known descendant wins; a conflict requires an explicit choice. Profile actions remain locked if a configured relay does not complete the check.
6. An encrypted session token is stored locally with a 24-hour expiry. Refresh restores the local session and runs verification again.

### Refresh or Navigation While Logged In

1. On page load, the app checks for a valid encrypted session token.
2. If valid and not expired, you stay logged in.
3. The app re-emits connected/profile events so UI state is fully restored.

### Logout

1. You click Logout in the profile card.
2. The app clears the encrypted session record.
3. A local force-logout marker is set so refresh cannot silently restore the old session.
4. The UI switches to logged-out mode (Wallet Status card with Connect Wallet controls).
5. Your encrypted profile remains stored locally for future reconnect with the same wallet.

### After Logout + Refresh

- You remain logged out.
- You must reconnect the wallet to start a new session.

---

## Session Behavior Contract

This is the intended contract enforced by the app:

1. Logged in should survive refresh/navigation.
2. Explicit logout must be authoritative.
3. Logout must not auto-recover session on refresh.
4. Re-login must require wallet connect.

Recent session bugfixes implement this contract in WalletConnect lifecycle and dashboard bootstrap logic.

---

## Where Data Is Stored

Storage is browser-local per origin, except that backup sync automatically attempts IPFS and Nostr after verification and on profile save or manual sync.

### IndexedDB

Database name: sovereignlink-vault  
Object store: profiles

Records:

- id: me
   - ciphertext: encrypted profile payload
   - walletKeyB64: wallet-derived key material (base64) used for local cryptography operations
- id: session
   - ciphertext: encrypted session token { did, iat, exp }
- id: profile:<did>
   - encrypted profile for a specific wallet identity; `me` is the active profile record
- id: backup-local:<did>
   - ciphertext: encrypted backup snapshot
   - metadata: source/hash/version/timestamp/durability
- id: backup-index:<did>
   - preferred source, last sync time, rolling snapshot metadata list (max 12)

### sessionStorage

Used only for temporary encrypted IPFS fallback payloads when direct IPFS upload is blocked by browser CORS constraints.

- Key prefix: sovereignlink-temp-ipfs:
- CID format: temp-session-...
- Cleared on logout

### localStorage

- sovereignlink-theme: theme preference
- sovereignlink-force-logout: logout guard flag to prevent silent session restoration after explicit logout

No cookies are used for auth.

---

## Encryption and Security Model (In Depth)

### 1. Client-Side-Only Encryption

- Encryption/decryption is done in the browser via Web Crypto API.
- Profile and session data are encrypted before writing to IndexedDB.
- The app never sends plaintext profile/session data to a backend API.

### 2. Key Derivation And Limitations

The app hashes the wallet's CIP-30 `signData` result for a fixed challenge to derive vault key material. The result depends on the selected wallet provider, signing address and signature encoding; deterministic cross-device recovery is not guaranteed across wallets or wallet implementations.

**Important:** `walletKeyB64` is stored in IndexedDB alongside the encrypted profile and local backup. Anyone or malicious script with access to that origin's stored data can obtain the key material and decrypt it. Logout does not remove the profile or its key. This is not a password-protected vault, not protection against a compromised browser or device, and not a production-ready security design. Earlier profile/backup data may have used public address-derived key material; those old encrypted backups must not be assumed confidential.

The app derives a symmetric AES key from wallet-derived bytes using PBKDF2:

- Algorithm: PBKDF2
- Hash: SHA-256
- Iterations: 120,000
- Salt: sovereignlink-vault:profiles
- Derived key: AES-GCM 256-bit

### 3. Cipher Format

Encrypted blobs are stored as:

- base64(iv).base64(ciphertext)

Where:

- iv is a random 12-byte nonce
- cipher uses AES-GCM authenticated encryption

### 4. DID Derivation

WalletConnect derives a deterministic DID locally using wallet name plus a SHA-256 hash of wallet-provided source material (pub key or change address fallback), producing a did:midnight identifier without server dependency.

### 5. Session Token Security

Session payload includes issued-at and expiry:

- iat: issued timestamp
- exp: expiration timestamp (24h)

On validation failure (expired/invalid), session is cleared.

### 6. Logout Guarantees

Logout now has two controls:

1. Remove session record from IndexedDB.
2. Set force-logout marker to block restore path on refresh.

This prevents edge cases where a quick refresh could previously recreate logged-in state from stale/session race conditions.

---

## Backup, Nostr And IPFS Behavior

SovereignLink uses a multi-store encrypted backup pattern:

1. Create encrypted profile snapshot (ipfsCid stripped from payload)
2. Save local snapshot (IndexedDB fallback)
3. Attempt uploads through the configured IPFS and Nostr providers
4. Update the local backup index and status

Nostr uses signed NIP-78 replaceable events and defaults to `wss://relay.damus.io`, `wss://nos.lol` and `wss://relay.primal.net`; set `PUBLIC_NOSTR_RELAYS` to a comma-separated list to change them. The vault card shows relay acknowledgements. Acceptance is not proof of long-term retention: relays can omit, delete or replay events, observe public metadata, or be unavailable. A response from every configured relay is currently required before edits are unlocked, but this cannot prove no newer copy exists elsewhere. Nostr recovery is experimental and depends on reproducing the same key and identity.

Profiles use a content revision hash, parent hash and up to 64 recorded ancestor hashes. Divergent revisions require user choice; old or unknown history can also produce a conflict. Revision metadata is still experimental: simultaneous updates, relay replay, failed syncs and other devices can cause conflicts or data loss. Keep independent backups. Backup divergence currently compares randomized ciphertext hashes, which are not a reliable measure of equal plaintext.

If browser/network policy blocks direct IPFS upload (common on localhost with ipfs.io), the app uses encrypted temporary session fallback and marks backup durability accordingly.

Important:

- Only encrypted payload is uploaded
- CID reference is stored in local encrypted profile
- IPFS pinning to a local node only persists while that node retains the data; `temp-session-` references are not IPFS CIDs

---

## What Leaves Your Device

Login and profile sync can contact configured Nostr relays and the IPFS endpoint automatically. They receive encrypted payloads and network metadata, including your IP address; Nostr event authors, timestamps, tags and payload size are public.

When IPFS sharing or backup runs:

- Encrypted payload and resulting CID interaction with gateway
- No plaintext profile fields should leave the browser

When you choose Midnight vault operations (Phase 2 path):

- Transaction data required for on-chain compact contract execution

---

## Folder Structure (Current)

```
sovereignlink-dapp-template/
├── .github/
│   └── copilot-instructions.md
├── contracts/
│   └── user-vault.compact
├── src/
│   ├── components/
│   │   ├── WalletConnect.ts
│   │   └── SovereignProfile.ts
│   ├── lib/
│   │   ├── storage.ts
│   │   ├── ipfs.ts
│   │   ├── backup.ts
│   │   ├── providers/            # IPFS and experimental Nostr adapters
│   │   ├── mesh.ts
│   │   └── did.ts
│   ├── pages/
│   │   └── index.astro
│   ├── layouts/
│   │   └── Layout.astro
│   └── styles/
│       └── global.css
├── astro.config.mjs
├── netlify.toml
└── package.json
```

---

## User Verification Checklist

Use this checklist to validate expected behavior:

1. Connect wallet -> profile card appears, connect button hidden.
2. Refresh page -> still logged in.
3. Logout -> logged-in cards hide, connect button returns.
4. Refresh page immediately after logout -> still logged out.
5. Reconnect wallet -> prior encrypted local profile restores.

---

## Phase Status

- Phase 1: complete
- Phase 2: in progress (backup fabric, conditional dashboard flow, session hardening active)
- Phase 3: planned

---

## Key Resources

- Midnight docs: https://docs.midnight.network/
- Mesh Midnight: https://meshjs.dev/midnight
- Open Props: https://open-props.style/
- Astro Netlify guide: https://docs.astro.build/en/guides/deploy/netlify/
