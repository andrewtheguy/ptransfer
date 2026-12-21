/**
 * The one STUN exchange the CLI makes itself: a Binding request to a public
 * server, whose answer is the address a NAT gave one of the CLI's sockets
 * (RFC 8489). ICE's own STUN — the connectivity checks between the two
 * peers — is str0m's, inside the wasm module; str0m gathers no candidates, so
 * the reflexive one comes from here.
 *
 * Pure encoding and decoding, with no socket in it.
 */

const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const MAGIC_COOKIE = 0x2112a442;
const HEADER_LENGTH = 20;
export const TRANSACTION_ID_LENGTH = 12;

const MAPPED_ADDRESS = 0x0001;
const XOR_MAPPED_ADDRESS = 0x0020;
const FAMILY_IPV4 = 0x01;
const FAMILY_IPV6 = 0x02;

const DEFAULT_STUN_PORT = 3478;

export interface StunServer {
  host: string;
  port: number;
}

/**
 * The server a `stun:` URL names, or null for anything else — a `turn:` URL
 * included, since the app uses no relay.
 */
export function parseStunUrl(url: string): StunServer | null {
  const match = /^stun:(\[[0-9a-fA-F:.]+\]|[^:/?#[\]]+)(?::(\d{1,5}))?$/.exec(
    url.trim(),
  );
  if (!match) return null;
  const host = match[1].replace(/^\[|\]$/g, '');
  const port = match[2] === undefined ? DEFAULT_STUN_PORT : Number(match[2]);
  if (port < 1 || port > 65535) return null;
  return { host, port };
}

/** A Binding request carrying `transactionId`, which must be 12 bytes. */
export function bindingRequest(transactionId: Uint8Array): Uint8Array {
  if (transactionId.length !== TRANSACTION_ID_LENGTH) {
    throw new Error('A STUN transaction id is 12 bytes');
  }
  const message = new Uint8Array(HEADER_LENGTH);
  const view = new DataView(message.buffer);
  view.setUint16(0, BINDING_REQUEST);
  view.setUint16(2, 0);
  view.setUint32(4, MAGIC_COOKIE);
  message.set(transactionId, 8);
  return message;
}

export interface BindingResponse {
  /** The request's transaction id, as lowercase hex. */
  transactionId: string;
  address: string;
  port: number;
}

export function transactionKey(transactionId: Uint8Array): string {
  let key = '';
  for (const byte of transactionId) key += byte.toString(16).padStart(2, '0');
  return key;
}

function formatIpv6(bytes: Uint8Array): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  }
  return groups.join(':');
}

/**
 * Read a Binding success response. Returns null for anything else, which is
 * most of what arrives on a socket ICE is also using.
 */
export function readBindingResponse(
  datagram: Uint8Array,
): BindingResponse | null {
  if (datagram.length < HEADER_LENGTH) return null;
  const view = new DataView(
    datagram.buffer,
    datagram.byteOffset,
    datagram.byteLength,
  );
  if (view.getUint16(0) !== BINDING_SUCCESS) return null;
  if (view.getUint32(4) !== MAGIC_COOKIE) return null;
  const length = view.getUint16(2);
  if (length % 4 !== 0 || HEADER_LENGTH + length > datagram.length) return null;
  const id = datagram.subarray(8, HEADER_LENGTH);
  const transactionId = transactionKey(id);

  let plain: { address: string; port: number } | null = null;
  let offset = HEADER_LENGTH;
  const end = HEADER_LENGTH + length;
  while (offset + 4 <= end) {
    const type = view.getUint16(offset);
    const size = view.getUint16(offset + 2);
    const value = offset + 4;
    if (value + size > end) return null;
    if (type === XOR_MAPPED_ADDRESS || type === MAPPED_ADDRESS) {
      const xored = type === XOR_MAPPED_ADDRESS;
      const family = datagram[value + 1];
      const addressLength = family === FAMILY_IPV4 ? 4 : 16;
      if (
        (family !== FAMILY_IPV4 && family !== FAMILY_IPV6) ||
        size < 4 + addressLength
      ) {
        return null;
      }
      const rawPort = view.getUint16(value + 2);
      const bytes = datagram.slice(value + 4, value + 4 + addressLength);
      if (xored) {
        // The address is XORed with the cookie, and past it — for IPv6 —
        // with the transaction id: the 16 bytes from offset 4 of the header.
        for (let i = 0; i < addressLength; i++) bytes[i] ^= datagram[4 + i];
      }
      const address = {
        address:
          family === FAMILY_IPV4
            ? Array.from(bytes).join('.')
            : formatIpv6(bytes),
        port: xored ? rawPort ^ (MAGIC_COOKIE >>> 16) : rawPort,
      };
      // XOR-MAPPED-ADDRESS is the one to believe: a NAT that rewrites
      // addresses it finds in payloads cannot have touched it.
      if (xored) return { transactionId, ...address };
      plain = address;
    }
    // Attribute values are padded to four bytes.
    offset = value + size + ((4 - (size % 4)) % 4);
  }
  return plain ? { transactionId, ...plain } : null;
}
