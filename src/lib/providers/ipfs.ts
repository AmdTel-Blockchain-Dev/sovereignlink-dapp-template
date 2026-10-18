import { resolveCID, uploadCiphertextToIPFS } from "../ipfs.ts";
import type { StorageProvider } from "./types.ts";

export const ipfsProvider: StorageProvider = {
  id: "ipfs",
  label: "IPFS",
  async put(ciphertext) {
    const upload = await uploadCiphertextToIPFS(ciphertext);
    return {
      ref: upload.cid,
      source: upload.source,
      durable: upload.durable,
      status: upload.status,
    };
  },
  async get(ref) {
    const url = resolveCID(ref);
    if (!url || url === "about:blank") throw new Error("Backup CID is unavailable in this session");
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to read backup payload (${response.status})`);
    return response.text();
  },
};
