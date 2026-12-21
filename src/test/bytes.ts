import { expect } from 'vitest';

/**
 * Assert that two byte arrays hold the same bytes.
 *
 * `toEqual` walks a typed array element by element through its generic deep
 * equality, which takes seconds on a megabyte payload and puts a test that
 * moves one near its timeout. This compares in a plain loop and, on a
 * mismatch, names the first offset that differs rather than diffing the whole
 * array.
 */
export function expectSameBytes(
  actual: Uint8Array | undefined,
  expected: Uint8Array,
  message = 'bytes',
): void {
  expect(actual, message).toBeInstanceOf(Uint8Array);
  const bytes = actual as Uint8Array;
  expect(bytes.length, `${message}: length`).toBe(expected.length);
  let differsAt = -1;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[i] !== expected[i]) {
      differsAt = i;
      break;
    }
  }
  expect(differsAt, `${message}: first differing offset`).toBe(-1);
}
