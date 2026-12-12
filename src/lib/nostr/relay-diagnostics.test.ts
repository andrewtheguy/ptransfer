import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n';
import { EVENT_KIND_FILE_CHUNK } from '../nostr-file/constants';
import { KIND_RELAY_DISCOVERY } from '../nostr-file/relay-pool';
import {
  parseRelayInput,
  probeDiscoveryRelay,
  probeDiscoveryRelays,
  probeSignalingRelay,
  probeSignalingRelays,
} from './relay-diagnostics';
import { DEFAULT_RELAYS, NIP66_RELAYS } from './relays';
import { EVENT_KIND_DATA_TRANSFER, EVENT_KIND_RENDEZVOUS } from './types';

type Frame = [string, ...unknown[]];
type StoredEvent = { id: string; kind: number; content: string };

/**
 * A scriptable relay: `behaviour` decides how it answers each published
 * event, so one test can be a working relay and the next one that accepts the
 * connection and then refuses a kind — the distinction the probe exists to
 * draw, and the one a connect-only check cannot make. `accept` and
 * `serveReadBack` take the kind, because a relay refusing one kind while
 * serving another is exactly what makes the two checks disagree.
 */
class FakeRelay {
  static instances: FakeRelay[] = [];
  static behaviour: {
    open?: boolean | 'hang';
    /** Open only after this long, unless the socket was closed first. */
    openAfterMs?: number;
    closeCode?: number;
    closeReason?: string;
    accept?: (kind: number) => { ok: boolean; reason?: string };
    serveReadBack?: (kind: number) => boolean;
    alterServedContent?: boolean;
    /** Events the relay already holds, served to a query for their kind. */
    stored?: { kind: number }[];
    /** Refuse every subscription with this reason instead of serving it. */
    refuseSubscription?: string;
    /** Serve what there is and then never say the page is complete. */
    withholdEose?: boolean;
    /** Drop the socket once the stored events are out, with this reason. */
    closeAfterServing?: string;
    /** End the subscription once the stored events are out, with this reason. */
    closeSubscriptionAfterServing?: string;
  } = {};

  url: string;
  sent: Frame[] = [];
  onopen: (() => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;

  private published: StoredEvent[] = [];
  private closed = false;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeRelay.instances.push(this);
    const { openAfterMs } = FakeRelay.behaviour;
    if (openAfterMs !== undefined) {
      // As a real socket: one closed while still connecting never opens.
      setTimeout(() => {
        if (!this.closed) this.onopen?.();
      }, openAfterMs);
      return;
    }
    queueMicrotask(() => {
      if (FakeRelay.behaviour.open === 'hang') return;
      if (FakeRelay.behaviour.open === false) {
        this.onerror?.({});
        this.onclose?.({
          code: FakeRelay.behaviour.closeCode ?? 1002,
          reason: FakeRelay.behaviour.closeReason ?? '',
        });
        return;
      }
      this.onopen?.();
    });
  }

  private reply(frame: Frame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  send(raw: string): void {
    // As a real socket: nothing sent after the close is answered.
    if (this.closed) return;
    const frame = JSON.parse(raw) as Frame;
    this.sent.push(frame);
    const [type] = frame;
    if (type === 'EVENT') {
      const event = frame[1] as StoredEvent;
      const verdict = FakeRelay.behaviour.accept?.(event.kind) ?? { ok: true };
      if (verdict.ok) this.published.push(event);
      this.reply(['OK', event.id, verdict.ok, verdict.reason ?? '']);
    } else if (type === 'REQ') {
      const subscription = frame[1] as string;
      const [kind] = (frame[2] as { kinds: number[] }).kinds;
      const { refuseSubscription, closeAfterServing } = FakeRelay.behaviour;
      if (refuseSubscription !== undefined) {
        this.reply(['CLOSED', subscription, refuseSubscription]);
        return;
      }
      for (const event of FakeRelay.behaviour.stored ?? []) {
        if (event.kind === kind) this.reply(['EVENT', subscription, event]);
      }
      if (closeAfterServing !== undefined) {
        this.closed = true;
        this.onclose?.({ code: 1000, reason: closeAfterServing });
        return;
      }
      const closeSubscription =
        FakeRelay.behaviour.closeSubscriptionAfterServing;
      if (closeSubscription !== undefined) {
        this.reply(['CLOSED', subscription, closeSubscription]);
        return;
      }
      if (FakeRelay.behaviour.withholdEose) return;
      const stored = this.published.find((event) => event.kind === kind);
      if (stored && (FakeRelay.behaviour.serveReadBack?.(kind) ?? true)) {
        this.reply([
          'EVENT',
          subscription,
          FakeRelay.behaviour.alterServedContent
            ? { ...stored, content: `${stored.content}tampered` }
            : stored,
        ]);
      }
      this.reply(['EOSE', subscription]);
    }
  }

  close(): void {
    this.closed = true;
  }
}

const RELAY = 'wss://relay.example';

const stubs = () => {
  FakeRelay.instances = [];
  FakeRelay.behaviour = {};
  vi.stubGlobal('WebSocket', FakeRelay);
  // The NIP-11 fallback only runs for a relay that already failed to
  // connect; unless a test says otherwise the host is simply not there.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('unreachable'))),
  );
};

describe('probeSignalingRelay', () => {
  beforeEach(stubs);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes both checks against a relay that takes every kind and serves it back', async () => {
    const result = await probeSignalingRelay(RELAY);
    expect(result.connect.status).toBe('ok');
    expect(result.pinExchange.passed).toBe(true);
    expect(result.codeExchange.passed).toBe(true);
    expect(result.pinExchange.rttMs).not.toBeNull();
    expect(result.codeExchange.rttMs).not.toBeNull();
    for (const check of [result.pinExchange, result.codeExchange]) {
      expect(check.steps.map((step) => step.status)).not.toContain('failed');
    }
  });

  it('publishes all three production kinds under one throwaway key', async () => {
    await probeSignalingRelay(RELAY);
    const events = FakeRelay.instances[0].sent
      .filter(([type]) => type === 'EVENT')
      .map(([, event]) => event as { kind: number; pubkey: string });
    expect(events.map((event) => event.kind).sort((a, b) => a - b)).toEqual([
      EVENT_KIND_RENDEZVOUS,
      EVENT_KIND_DATA_TRANSFER,
      EVENT_KIND_FILE_CHUNK,
    ]);
    expect(new Set(events.map((event) => event.pubkey)).size).toBe(1);
  });

  it('bounds the rendezvous it leaves behind with a NIP-40 expiration', async () => {
    await probeSignalingRelay(RELAY);
    const [, rendezvous] = FakeRelay.instances[0].sent.find(
      ([type, event]) =>
        type === 'EVENT' &&
        (event as { kind: number }).kind === EVENT_KIND_RENDEZVOUS,
    ) as [string, { created_at: number; tags: string[][] }];
    const expiration = rendezvous.tags.find(([tag]) => tag === 'expiration');
    expect(expiration).toBeDefined();
    expect(Number(expiration?.[1])).toBeGreaterThan(rendezvous.created_at);
  });

  // The case that motivates the split: one relay, two verdicts. A kind
  // allowlist that omits the signaling kinds still carries Code Exchange's
  // control channel perfectly well, and a single verdict would have to lie
  // about one of them.
  it('separates the verdicts when a relay takes one method and refuses the other', async () => {
    FakeRelay.behaviour = {
      accept: (kind) =>
        kind === EVENT_KIND_FILE_CHUNK
          ? { ok: true }
          : { ok: false, reason: `kind ${kind} not permitted in this relay` },
    };
    const result = await probeSignalingRelay(RELAY);
    expect(result.connect.status).toBe('ok');
    expect(result.pinExchange.passed).toBe(false);
    expect(result.codeExchange.passed).toBe(true);
    const [writeRendezvous] = result.pinExchange.steps;
    expect(writeRendezvous.detail).toBe(
      `kind ${EVENT_KIND_RENDEZVOUS} not permitted in this relay`,
    );
  });

  it('separates them the other way round too', async () => {
    FakeRelay.behaviour = {
      accept: (kind) =>
        kind === EVENT_KIND_FILE_CHUNK
          ? { ok: false, reason: 'chunk kind not permitted' }
          : { ok: true },
    };
    const result = await probeSignalingRelay(RELAY);
    expect(result.pinExchange.passed).toBe(true);
    expect(result.codeExchange.passed).toBe(false);
    const [writeControl, readControl] = result.codeExchange.steps;
    expect(writeControl.detail).toBe('chunk kind not permitted');
    // Nothing landed, so the read had nothing to prove — not a second failure.
    expect(readControl.status).toBe('skipped');
    expect(readControl.detail).toBe('the write was refused');
  });

  it('fails the check whose write was acknowledged and then not served', async () => {
    FakeRelay.behaviour = {
      serveReadBack: (kind) => kind !== EVENT_KIND_RENDEZVOUS,
    };
    const result = await probeSignalingRelay(RELAY);
    expect(result.pinExchange.passed).toBe(false);
    expect(result.codeExchange.passed).toBe(true);
    const readRendezvous = result.pinExchange.steps[2];
    expect(readRendezvous.status).toBe('failed');
    expect(readRendezvous.detail).toBe('acknowledged but not served');
  });

  it('fails the control check when the relay serves back altered content', async () => {
    FakeRelay.behaviour = { alterServedContent: true };
    const result = await probeSignalingRelay(RELAY);
    expect(result.codeExchange.passed).toBe(false);
    const readControl = result.codeExchange.steps[1];
    expect(readControl.status).toBe('failed');
    expect(readControl.detail).toBe('served altered content');
  });

  // A silent close has no reason of the relay's to show, so the one shown is
  // made up here and has to be in the reader's language.
  it('translates the reason it makes up for a silent close', async () => {
    FakeRelay.behaviour = { closeAfterServing: '' };
    setLocale('es');
    try {
      const result = await probeSignalingRelay(RELAY);
      expect(result.connect.status).toBe('ok');
      expect(result.pinExchange.passed).toBe(false);
      expect(result.pinExchange.steps[2]).toMatchObject({
        status: 'failed',
        detail: 'cerrado (código 1000)',
      });
    } finally {
      setLocale('en');
    }
  });

  it('keeps the reason a relay gave for closing as it was sent', async () => {
    FakeRelay.behaviour = { closeAfterServing: 'going away' };
    setLocale('es');
    try {
      const result = await probeSignalingRelay(RELAY);
      expect(result.pinExchange.steps[2]).toMatchObject({
        status: 'failed',
        detail: 'going away',
      });
    } finally {
      setLocale('en');
    }
  });

  // One problem must read as one problem: a relay that never opened has not
  // refused anything, so every later step is 'not attempted', not a failure.
  it('reports an unreachable relay as a single connect failure', async () => {
    FakeRelay.behaviour = { open: false, closeReason: 'TLS handshake failed' };
    const result = await probeSignalingRelay(RELAY);
    expect(result.connect.status).toBe('failed');
    // A reason the socket actually gave is kept; only the HTTPS verdict is
    // appended to it.
    expect(result.connect.detail).toContain('TLS handshake failed');
    expect(result.pinExchange.passed).toBe(false);
    expect(result.codeExchange.passed).toBe(false);
    for (const check of [result.pinExchange, result.codeExchange]) {
      for (const step of check.steps) {
        expect(step.status).toBe('skipped');
        expect(step.detail).toBe('not attempted');
      }
    }
  });

  // A socket that hangs instead of closing must read the same way as one that
  // was refused: one problem, at the step that had it.
  it('reports a connect that never resolves as a single timed-out step', async () => {
    FakeRelay.behaviour = { open: 'hang' };
    const result = await probeSignalingRelay(RELAY, 30);
    expect(result.connect.status).toBe('failed');
    expect(result.connect.detail).toContain('timed out');
    for (const check of [result.pinExchange, result.codeExchange]) {
      for (const step of check.steps) {
        expect(step.status).toBe('skipped');
        expect(step.detail).toBe('not attempted');
      }
    }
  });

  // Browsers give page script nothing but close code 1006, so without this
  // fallback the page would report every network failure identically.
  it('asks the relay over HTTPS why the socket failed', async () => {
    FakeRelay.behaviour = { open: false, closeCode: 1006, closeReason: '' };
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ status: 503 } as Response)),
    );
    const result = await probeSignalingRelay(RELAY);
    expect(fetch).toHaveBeenCalledWith(
      'https://relay.example/',
      expect.objectContaining({
        headers: { Accept: 'application/nostr+json' },
      }),
    );
    // The host is up and refusing the upgrade — not the same problem as a
    // host that cannot be reached at all.
    expect(result.connect.detail).toBe(
      'WebSocket refused · host answers HTTPS 503',
    );
  });

  it('says so when the host cannot be reached over HTTPS either', async () => {
    FakeRelay.behaviour = { open: false, closeCode: 1006, closeReason: '' };
    const result = await probeSignalingRelay(RELAY);
    expect(result.connect.detail).toBe(
      'WebSocket refused · host unreachable over HTTPS too (DNS, TLS, or blocked)',
    );
  });

  it('does not ask HTTPS about a relay that connected fine', async () => {
    await probeSignalingRelay(RELAY);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('probeSignalingRelays', () => {
  beforeEach(stubs);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports every relay it was given, canonicalized and deduplicated', async () => {
    const results = await probeSignalingRelays([
      'wss://a.example',
      'wss://a.example/',
      'wss://b.example',
    ]);
    expect(results.map((result) => result.url)).toEqual([
      'wss://a.example',
      'wss://b.example',
    ]);
  });

  it('drops anything that is not a usable clearnet relay URL', async () => {
    const results = await probeSignalingRelays([
      'wss://a.example',
      // An onion relay needs Tor, and probing it here would open the very
      // clearnet socket anonymous signaling exists to avoid.
      'ws://oxtrdevav64z64yb7x6rjg4ntzqjhedm5b5zjqulugknhzr46ny2qbad.onion',
      'http://a.example',
    ]);
    expect(results.map((result) => result.url)).toEqual(['wss://a.example']);
  });
});

/** A signed NIP-66 relay-discovery event naming `relay` in its `d` tag. */
const discoveryEvent = (relay: string) =>
  finalizeEvent(
    {
      kind: KIND_RELAY_DISCOVERY,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', relay]],
      content: '',
    },
    generateSecretKey(),
  );

describe('probeDiscoveryRelay', () => {
  beforeEach(stubs);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes a relay whose first page names relays a transfer could probe', async () => {
    FakeRelay.behaviour = {
      stored: [
        discoveryEvent('wss://one.example'),
        discoveryEvent('wss://two.example'),
      ],
    };
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.connect.status).toBe('ok');
    expect(result.discovery.passed).toBe(true);
    expect(result.discovery.rttMs).not.toBeNull();
    const [query, candidates] = result.discovery.steps;
    expect(query).toMatchObject({ status: 'ok', detail: '2 events' });
    expect(candidates).toMatchObject({ status: 'ok', detail: '2 relays' });
  });

  it('asks for the page a transfer asks for and writes nothing', async () => {
    await probeDiscoveryRelay(RELAY);
    const { sent } = FakeRelay.instances[0];
    expect(sent.map(([type]) => type)).toEqual(['REQ']);
    expect(sent[0][2]).toEqual({ kinds: [KIND_RELAY_DISCOVERY], limit: 100 });
  });

  // An empty page is what sends discovery back to the signaling relays, so it
  // has to read as a failure even though the relay answered correctly.
  it('fails a relay that answers with nothing', async () => {
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.discovery.passed).toBe(false);
    const [query, candidates] = result.discovery.steps;
    expect(query).toMatchObject({ status: 'ok', detail: '0 events' });
    expect(candidates).toMatchObject({
      status: 'failed',
      detail: 'none usable',
    });
  });

  // Neither hardcoded pool may carry chunks, so a page naming only those
  // relays gives a transfer nothing to probe.
  it('fails a relay that only names the hardcoded pools', async () => {
    FakeRelay.behaviour = {
      stored: [
        discoveryEvent(DEFAULT_RELAYS[0]),
        discoveryEvent(NIP66_RELAYS[0]),
        discoveryEvent('ws://not-a-usable-relay.example'),
      ],
    };
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.discovery.passed).toBe(false);
    const [query, candidates] = result.discovery.steps;
    expect(query).toMatchObject({ status: 'ok', detail: '3 events' });
    expect(candidates.status).toBe('failed');
  });

  // A transfer's pool verifies what it is served, so an event it would drop
  // cannot be what makes this relay pass.
  it('does not count an event whose signature does not verify', async () => {
    const forged = {
      ...discoveryEvent('wss://one.example'),
      tags: [['d', 'wss://forged.example']],
    };
    FakeRelay.behaviour = { stored: [forged] };
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.discovery.passed).toBe(false);
    expect(result.discovery.steps[0]).toMatchObject({
      status: 'ok',
      detail: '0 events',
    });
  });

  it('reports a refused subscription with the reason the relay gave', async () => {
    FakeRelay.behaviour = {
      stored: [discoveryEvent('wss://one.example')],
      refuseSubscription: 'auth-required: sign in first',
    };
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.discovery.passed).toBe(false);
    const [query, candidates] = result.discovery.steps;
    expect(query).toMatchObject({
      status: 'failed',
      detail: 'auth-required: sign in first',
    });
    expect(candidates).toMatchObject({
      status: 'skipped',
      detail: 'the query failed',
    });
  });

  // A relay that ends the subscription itself has still served what it sent
  // first, and a transfer keeps those events.
  it('counts what arrived before the relay closed the subscription', async () => {
    FakeRelay.behaviour = {
      stored: [discoveryEvent('wss://one.example')],
      closeSubscriptionAfterServing: 'rate-limited: slow down',
    };
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.discovery.passed).toBe(true);
    const [query, candidates] = result.discovery.steps;
    expect(query).toMatchObject({
      status: 'ok',
      detail: '1 event · rate-limited: slow down',
    });
    expect(candidates).toMatchObject({ status: 'ok', detail: '1 relay' });
  });

  it('fails a subscription closed with no reason before anything arrived', async () => {
    FakeRelay.behaviour = { closeSubscriptionAfterServing: '' };
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.discovery.passed).toBe(false);
    const [query, candidates] = result.discovery.steps;
    expect(query).toMatchObject({
      status: 'failed',
      detail: 'subscription refused',
    });
    expect(candidates).toMatchObject({
      status: 'skipped',
      detail: 'the query failed',
    });
  });

  // Discovery keeps whatever a slow relay sent before its wait ran out, so
  // the probe must not fail a relay a transfer would have used.
  it('counts what arrived when the page is never completed', async () => {
    FakeRelay.behaviour = {
      stored: [discoveryEvent('wss://one.example')],
      withholdEose: true,
    };
    const result = await probeDiscoveryRelay(RELAY, 1000, 30);
    expect(result.discovery.passed).toBe(true);
    const [query, candidates] = result.discovery.steps;
    expect(query).toMatchObject({
      status: 'ok',
      detail: '1 event · timed out',
    });
    expect(candidates).toMatchObject({ status: 'ok', detail: '1 relay' });
  });

  it('fails a page that never arrives', async () => {
    FakeRelay.behaviour = { withholdEose: true };
    const result = await probeDiscoveryRelay(RELAY, 1000, 30);
    expect(result.connect.status).toBe('ok');
    expect(result.discovery.passed).toBe(false);
    const [query, candidates] = result.discovery.steps;
    expect(query).toMatchObject({ status: 'failed', detail: 'timed out' });
    expect(candidates.status).toBe('skipped');
  });

  it('counts what arrived before the relay dropped the socket', async () => {
    FakeRelay.behaviour = {
      stored: [discoveryEvent('wss://one.example')],
      closeAfterServing: 'going away',
    };
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.discovery.passed).toBe(true);
    expect(result.discovery.steps[0]).toMatchObject({
      status: 'ok',
      detail: '1 event · going away',
    });
  });

  // A silent close has no reason of the relay's to show, so the one shown is
  // made up here and has to be in the reader's language.
  it('translates the reason it makes up for a silent close', async () => {
    FakeRelay.behaviour = {
      stored: [discoveryEvent('wss://one.example')],
      closeAfterServing: '',
    };
    setLocale('es');
    try {
      const result = await probeDiscoveryRelay(RELAY);
      expect(result.discovery.steps[0]).toMatchObject({
        status: 'ok',
        detail: '1 evento · cerrado (código 1000)',
      });
    } finally {
      setLocale('en');
    }
  });

  // Discovery gives a relay 7 seconds to connect, so a relay slower than
  // that is one a transfer never hears from, whatever it would have served.
  describe('with a relay that is slow to connect', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('fails one that takes longer than discovery waits', async () => {
      FakeRelay.behaviour = {
        openAfterMs: 9000,
        stored: [discoveryEvent('wss://one.example')],
      };
      const pending = probeDiscoveryRelay(RELAY);
      await vi.advanceTimersByTimeAsync(9000);
      const result = await pending;
      expect(result.connect.status).toBe('failed');
      expect(result.connect.detail).toContain('timed out');
      expect(result.discovery.passed).toBe(false);
    });

    it('passes one that connects just inside that wait', async () => {
      FakeRelay.behaviour = {
        openAfterMs: 6900,
        stored: [discoveryEvent('wss://one.example')],
      };
      const pending = probeDiscoveryRelay(RELAY);
      await vi.advanceTimersByTimeAsync(6900);
      const result = await pending;
      expect(result.connect.status).toBe('ok');
      expect(result.discovery.passed).toBe(true);
    });
  });

  it('reports an unreachable relay as a single connect failure', async () => {
    FakeRelay.behaviour = { open: false, closeReason: 'TLS handshake failed' };
    const result = await probeDiscoveryRelay(RELAY);
    expect(result.connect.status).toBe('failed');
    expect(result.connect.detail).toContain('TLS handshake failed');
    expect(result.connect.detail).toContain('unreachable over HTTPS');
    expect(result.discovery.passed).toBe(false);
    for (const step of result.discovery.steps) {
      expect(step.status).toBe('skipped');
      expect(step.detail).toBe('not attempted');
    }
  });

  it('reports a connect that never resolves as a single timed-out step', async () => {
    FakeRelay.behaviour = { open: 'hang' };
    const result = await probeDiscoveryRelay(RELAY, 30);
    expect(result.connect.status).toBe('failed');
    expect(result.connect.detail).toContain('timed out');
    for (const step of result.discovery.steps) {
      expect(step.status).toBe('skipped');
      expect(step.detail).toBe('not attempted');
    }
  });
});

describe('probeDiscoveryRelays', () => {
  beforeEach(stubs);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports every relay it was given, canonicalized and deduplicated', async () => {
    const results = await probeDiscoveryRelays([
      'wss://a.example',
      'wss://a.example/',
      'wss://b.example',
    ]);
    expect(results.map((result) => result.url)).toEqual([
      'wss://a.example',
      'wss://b.example',
    ]);
  });
});

describe('parseRelayInput', () => {
  it('accepts a list however it was separated', () => {
    const { relays } = parseRelayInput(
      'wss://a.example\nwss://b.example, wss://c.example wss://d.example',
    );
    expect(relays).toEqual([
      'wss://a.example',
      'wss://b.example',
      'wss://c.example',
      'wss://d.example',
    ]);
  });

  // What people actually type. Refusing it would be pedantry: a relay URL has
  // one plausible scheme.
  it('fills in the scheme for a bare hostname', () => {
    expect(parseRelayInput('nostr.example').relays).toEqual([
      'wss://nostr.example',
    ]);
  });

  it('canonicalizes and deduplicates', () => {
    const { relays } = parseRelayInput(
      'wss://a.example/ wss://a.example:443 wss://A.example',
    );
    expect(relays).toEqual(['wss://a.example']);
  });

  // Pasting straight out of a source file or a JSON list is the point.
  it('strips the punctuation a pasted list brings with it', () => {
    const { relays } = parseRelayInput(
      `['wss://a.example', "wss://b.example"]`,
    );
    expect(relays).toEqual(['wss://a.example', 'wss://b.example']);
  });

  // A dropped entry with no explanation is the failure this page exists to
  // cure, so every rejection says which entry and why.
  it('reports what it refused instead of dropping it', () => {
    const { relays, rejected } = parseRelayInput(
      'wss://a.example http://b.example not a url',
    );
    expect(relays).toEqual(['wss://a.example']);
    expect(rejected.map((entry) => entry.raw)).toEqual([
      'http://b.example',
      'not',
      'a',
      'url',
    ]);
    expect(rejected[0].reason).toBe('not a usable wss:// relay URL');
    // `wss://` in front of a single word parses as a URL this app would
    // otherwise accept, so prose typed into the box must not become a probe
    // list.
    expect(rejected[1].reason).toBe('not a URL');
  });

  it('names an onion address for what it is', () => {
    const { rejected } = parseRelayInput(
      'ws://oxtrdevav64z64yb7x6rjg4ntzqjhedm5b5zjqulugknhzr46ny2qbad.onion',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toContain('only through Tor');
  });

  it('is empty for empty input', () => {
    expect(parseRelayInput('   \n  ')).toEqual({ relays: [], rejected: [] });
  });
});
