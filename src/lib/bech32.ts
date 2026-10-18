const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) if ((top >>> i) & 1) chk ^= GEN[i] ?? 0;
  }
  return chk;
}

function toFiveBitGroups(bytes: number[]): number[] {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

// Cardano header nibble picks the prefix; Byron (type 8) and unknown types return null.
export function hexToBech32Address(hex: string): string | null {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return null;
  const bytes = hex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [];
  const header = bytes[0];
  if (header === undefined) return null;
  const type = header >> 4;
  const isMainnet = (header & 0x0f) === 1;
  let base: string;
  if (type <= 7) base = "addr";
  else if (type === 14 || type === 15) base = "stake";
  else return null;
  const hrp = isMainnet ? base : `${base}_test`;
  const data = toFiveBitGroups(bytes);
  const hrpValues = [...hrp].map((c) => c.charCodeAt(0));
  const mod =
    polymod([
      ...hrpValues.map((c) => c >> 5),
      0,
      ...hrpValues.map((c) => c & 31),
      ...data,
      0,
      0,
      0,
      0,
      0,
      0,
    ]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...checksum].map((v) => CHARSET[v]).join("")}`;
}
