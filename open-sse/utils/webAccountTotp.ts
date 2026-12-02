import { createHmac } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const WEB_ACCOUNT_TOTP_PERIOD_MS = 30_000;

/** RFC 6238's common authenticator profile: SHA-1, six digits, 30-second steps. */
export function webAccountTotp(seed: string, now = Date.now()): string {
  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const character of seed) {
    const digit = BASE32_ALPHABET.indexOf(character);
    if (digit === -1) throw new Error("Invalid Base32 seed");
    accumulator = (accumulator << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 255);
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / WEB_ACCOUNT_TOTP_PERIOD_MS)));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
