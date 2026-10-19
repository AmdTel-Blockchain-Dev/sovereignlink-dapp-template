import { schnorr } from "@noble/curves/secp256k1.js";
import { getStoredWalletKey } from "../storage.ts";
import type { StorageProvider } from "./types.ts";

type NostrEvent = {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
};

// NIP-78 application-specific data: a replaceable event, so the newest write is always findable by author + d tag.
const KIND = 30078;
const D_TAG = "sovereignlink-profile:v1";
const TIMEOUT_MS = 6000;
const DEFAULT_RELAYS = ["wss://relay.damus.io", "wss://nos.lol", "wss://relay.primal.net"];

function relayList(): string[] {
  const configured = import.meta.env?.PUBLIC_NOSTR_RELAYS as string | undefined;
  const list = configured
    ?.split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  return list?.length ? list : DEFAULT_RELAYS;
}

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const fromHex = (hex: string) =>
  Uint8Array.from(hex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? []);

async function sha256(input: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

// Nostr identity is derived from the wallet-signature vault key, so only the wallet can write or recover it.
async function getNostrKeys(): Promise<{ secret: Uint8Array; pubkey: string }> {
  const vaultKey = await getStoredWalletKey();
  if (!vaultKey) throw new Error("Wallet key unavailable for Nostr identity");
  const secret = await sha256(`nostr-key:v1:${toHex(vaultKey)}`);
  return { secret, pubkey: toHex(schnorr.getPublicKey(secret)) };
}

function eventId(event: Omit<NostrEvent, "id" | "sig">): Promise<Uint8Array> {
  return sha256(
    JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]),
  );
}

async function signEvent(content: string): Promise<NostrEvent> {
  const { secret, pubkey } = await getNostrKeys();
  const base = {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: KIND,
    tags: [["d", D_TAG]],
    content,
  };
  const id = await eventId(base);
  return { ...base, id: toHex(id), sig: toHex(schnorr.sign(id, secret)) };
}

// Opens one relay connection; resolves when the handler calls finish, or on error/timeout.
function talkToRelay(
  url: string,
  onOpen: (send: (message: unknown[]) => void) => void,
  onMessage: (data: unknown[], finish: () => void) => void,
): Promise<void> {
  return new Promise((resolve) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      if (socket.readyState <= WebSocket.OPEN) socket.close();
      resolve();
    };
    const timer = setTimeout(finish, TIMEOUT_MS);
    socket.onerror = finish;
    socket.onclose = finish;
    socket.onopen = () => onOpen((message) => socket.send(JSON.stringify(message)));
    socket.onmessage = (message) => {
      try {
        onMessage(JSON.parse(String(message.data)) as unknown[], finish);
      } catch {
        // Malformed relay frames are ignored.
      }
    };
  });
}

export const nostrProvider: StorageProvider = {
  id: "nostr",
  label: "Nostr relays",
  async put(ciphertext) {
    const event = await signEvent(ciphertext);
    let accepted = 0;
    await Promise.all(
      relayList().map((url) =>
        talkToRelay(
          url,
          (send) => send(["EVENT", event]),
          (data, finish) => {
            if (data[0] !== "OK" || data[1] !== event.id) return;
            if (data[2] === true) accepted += 1;
            finish();
          },
        ),
      ),
    );
    if (!accepted) throw new Error("No Nostr relay accepted the backup");
    // Relays give no retention guarantee, so only count it durable when several hold it.
    return { ref: event.id, source: "nostr", durable: accepted >= 2, status: "ok" };
  },
  async get() {
    const { pubkey } = await getNostrKeys();
    const filter = { authors: [pubkey], kinds: [KIND], "#d": [D_TAG], limit: 1 };
    const found: NostrEvent[] = [];
    await Promise.all(
      relayList().map((url) => {
        const subId = `sl-${Math.random().toString(36).slice(2, 10)}`;
        return talkToRelay(
          url,
          (send) => send(["REQ", subId, filter]),
          (data, finish) => {
            if (data[1] !== subId) return;
            if (data[0] === "EVENT") found.push(data[2] as NostrEvent);
            if (data[0] === "EOSE") finish();
          },
        );
      }),
    );
    // A relay could replay an old valid event, so take the newest verified one across all relays.
    const newestFirst = found
      .filter((event) => event.pubkey === pubkey)
      .sort((a, b) => b.created_at - a.created_at);
    for (const event of newestFirst) {
      const id = await eventId(event);
      if (toHex(id) === event.id && schnorr.verify(fromHex(event.sig), id, fromHex(event.pubkey))) {
        return event.content;
      }
    }
    throw new Error("No verified Nostr backup found on the configured relays");
  },
};
