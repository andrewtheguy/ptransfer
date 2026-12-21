import { describe, expect, it } from 'vitest';
import {
  bindingRequest,
  parseStunUrl,
  readBindingResponse,
  transactionKey,
} from './stun';

function bytes(hex: string): Uint8Array {
  const digits = hex.replace(/\s+/g, '');
  const out = new Uint8Array(digits.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const TRANSACTION = 'b7e7a701bc34d686fa87dfae';

// RFC 5769 section 2.2: the sample IPv4 response.
const IPV4_RESPONSE = bytes(`
  0101 003c 2112a442 ${TRANSACTION}
  8022 000b 7465737420766563746f7220
  0020 0008 0001a147 e112a643
  0008 0014 2b91f599fd9e90c38c7489f92af9ba53f06be7d7
  8028 0004 c07d4c96
`);

// RFC 5769 section 2.3: the sample IPv6 response.
const IPV6_RESPONSE = bytes(`
  0101 0048 2112a442 ${TRANSACTION}
  8022 000b 7465737420766563746f7220
  0020 0014 0002a147 0113a9faa5d3f179bc25f4b5bed2b9d9
  0008 0014 a382954e4be67bf11784c97c8292c275bfe3ed41
  8028 0004 c8fb0b4c
`);

describe('parseStunUrl', () => {
  it('reads a host with and without a port', () => {
    expect(parseStunUrl('stun:stun.example.org:19302')).toEqual({
      host: 'stun.example.org',
      port: 19302,
    });
    expect(parseStunUrl('stun:stun.example.org')).toEqual({
      host: 'stun.example.org',
      port: 3478,
    });
  });

  it('reads a bracketed IPv6 address', () => {
    expect(parseStunUrl('stun:[2001:db8::1]:3479')).toEqual({
      host: '2001:db8::1',
      port: 3479,
    });
  });

  it('refuses anything that is not a stun URL', () => {
    expect(parseStunUrl('turn:turn.example.org:3478')).toBeNull();
    expect(parseStunUrl('stun:stun.example.org:0')).toBeNull();
    expect(parseStunUrl('stun:stun.example.org:70000')).toBeNull();
    expect(parseStunUrl('stun:stun.example.org?transport=tcp')).toBeNull();
  });
});

describe('bindingRequest', () => {
  it('is a bare header carrying the transaction id', () => {
    const request = bindingRequest(bytes(TRANSACTION));
    expect(transactionKey(request)).toBe(`000100002112a442${TRANSACTION}`);
  });

  it('refuses a transaction id of the wrong length', () => {
    expect(() => bindingRequest(new Uint8Array(8))).toThrow();
  });
});

describe('readBindingResponse', () => {
  it('reads the XOR-mapped IPv4 address', () => {
    expect(readBindingResponse(IPV4_RESPONSE)).toEqual({
      transactionId: TRANSACTION,
      address: '192.0.2.1',
      port: 32853,
    });
  });

  it('reads the XOR-mapped IPv6 address', () => {
    expect(readBindingResponse(IPV6_RESPONSE)).toEqual({
      transactionId: TRANSACTION,
      address: '2001:db8:1234:5678:11:2233:4455:6677',
      port: 32853,
    });
  });

  it('reads a response that is a view into a larger buffer', () => {
    const padded = new Uint8Array(IPV4_RESPONSE.length + 8);
    padded.set(IPV4_RESPONSE, 8);
    expect(readBindingResponse(padded.subarray(8))?.address).toBe('192.0.2.1');
  });

  it('falls back to a plain MAPPED-ADDRESS', () => {
    const response = bytes(`
      0101 000c 2112a442 ${TRANSACTION}
      0001 0008 00018055 c0000201
    `);
    expect(readBindingResponse(response)).toEqual({
      transactionId: TRANSACTION,
      address: '192.0.2.1',
      port: 32853,
    });
  });

  it('takes nothing else for a response', () => {
    const request = bindingRequest(bytes(TRANSACTION));
    expect(readBindingResponse(request)).toBeNull();
    // A length that runs past the datagram.
    expect(readBindingResponse(IPV4_RESPONSE.subarray(0, 40))).toBeNull();
    // An attribute that runs past the message.
    const truncated = IPV4_RESPONSE.slice(0, 44);
    truncated[3] = 24;
    expect(readBindingResponse(truncated)).toBeNull();
    // No address in it at all.
    expect(
      readBindingResponse(bytes(`0101 0000 2112a442 ${TRANSACTION}`)),
    ).toBeNull();
    // DTLS, which shares the socket.
    expect(readBindingResponse(new Uint8Array(64).fill(22))).toBeNull();
  });
});
