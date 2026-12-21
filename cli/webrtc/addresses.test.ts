import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import { hostAddresses, socketAddress } from './addresses';

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  };
}

function v6(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/64`,
    scopeid: 0,
  };
}

describe('hostAddresses', () => {
  it('offers every address a peer could reach', () => {
    expect(
      hostAddresses({
        lo: [v4('127.0.0.1', true), v6('::1', true)],
        eth0: [v4('192.0.2.10'), v6('2001:db8::10'), v6('fe80::1')],
        wlan0: [v4('198.51.100.7'), v6('fd00::7'), v6('FEBF::2')],
      }),
    ).toEqual([
      { address: '192.0.2.10', family: 'IPv4' },
      { address: '2001:db8::10', family: 'IPv6' },
      { address: '198.51.100.7', family: 'IPv4' },
      { address: 'fd00::7', family: 'IPv6' },
    ]);
  });

  it('leaves out an IPv4 address an interface gave itself', () => {
    expect(
      hostAddresses({
        eth0: [v4('169.254.1.2')],
        wlan0: [v4('198.51.100.7'), v4('169.25.4.1')],
      }),
    ).toEqual([
      { address: '198.51.100.7', family: 'IPv4' },
      { address: '169.25.4.1', family: 'IPv4' },
    ]);
  });

  it('offers an address once however many interfaces carry it', () => {
    expect(
      hostAddresses({ eth0: [v4('192.0.2.10')], eth1: [v4('192.0.2.10')] }),
    ).toEqual([{ address: '192.0.2.10', family: 'IPv4' }]);
  });

  it('offers loopback when there is nothing else', () => {
    expect(
      hostAddresses({
        lo: [v4('127.0.0.1', true), v6('::1', true)],
        eth0: [v6('fe80::1')],
        down: undefined,
      }),
    ).toEqual([
      { address: '127.0.0.1', family: 'IPv4' },
      { address: '::1', family: 'IPv6' },
    ]);
  });
});

describe('socketAddress', () => {
  it('brackets an IPv6 address', () => {
    expect(socketAddress({ address: '192.0.2.10', family: 'IPv4' }, 5000)).toBe(
      '192.0.2.10:5000',
    );
    expect(
      socketAddress({ address: '2001:db8::10', family: 'IPv6' }, 5000),
    ).toBe('[2001:db8::10]:5000');
  });
});
