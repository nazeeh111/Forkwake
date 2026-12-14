// Shared CLI and runtime value checks, independent of the Wasm transformer.
export const SEQUENCE_LIMIT = 32;

export function integer(value, low, high, label) {
  if (!Number.isInteger(value) || value < low || value > high) throw Error(`Invalid ${label}`);
  return value;
}

export function i32(value) {
  return integer(value, -2147483648, 2147483647, 'i32 value');
}

export function decodeBase64(value, maximum, label = 'base64') {
  // A repeating group can exhaust V8's regexp stack on full-memory snapshots.
  if (typeof value !== 'string' || value.length > Math.ceil(maximum / 3) * 4 ||
      value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw Error(`Invalid ${label}`);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > maximum || bytes.toString('base64') !== value) throw Error(`Invalid ${label}`);
  return bytes;
}
