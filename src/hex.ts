import { hex as scure } from "@scure/base";

export const toHex = (bytes: Uint8Array): string => scure.encode(bytes);
export const fromHex = (text: string): Uint8Array => scure.decode(text);
export const randomBytes = (n = 32): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
/** A random field element, under 2^248 so it's always in the field. */
export const randomField = (): bigint => BigInt(`0x${toHex(randomBytes(31))}`);
export const isHex32 = (text: unknown): text is string =>
  typeof text === "string" && /^[0-9a-f]{64}$/i.test(text);
