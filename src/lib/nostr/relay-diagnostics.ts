import {
  type Event,
  finalizeEvent,
  validateEvent,
  verifyEvent,
} from 'nostr-tools';
import { t } from '@/lib/i18n';
import { wipeBufferSource } from '../crypto/memory';
import { chunkAad, encodeChunkContent } from '../nostr-file/codec';
import {
  CONTROL_PROBE_BYTES,
  DISCOVERY_CANDIDATE_LIMIT,
  DISCOVERY_PAGE_MAX_WAIT_MS,
} from '../nostr-file/constants';
import { buildProbeEvent } from '../nostr-file/events';
import {
  KIND_RELAY_DISCOVERY,
  parseRelayCandidates,
} from '../nostr-file/relay-pool';
import { generateEphemeralKeys } from './events';
import { DEFAULT_RELAYS, NIP66_RELAYS, normalizeRelayUrl } from './relays';
import { EVENT_KIND_DATA_TRANSFER, EVENT_KIND_RENDEZVOUS } from './types';

/**
 * A relay that has not finished the whole round trip by now is not usable for
 * signaling anyway: a PIN rotation is far shorter than a peer's patience.
 */
const PROBE_TIMEOUT_MS = 12_000;

/**
 * NIP-40 lifetime for the probe's kind-4243 event. The rendezvous is a
 * regular kind, so relays retain it; a probe that left one behind for the
 * real expiration window would litter the pool every time this page is used.
 */
const PROBE_EXPIRATION_SEC = 60;

/**
 * Budget for the NIP-11 read that explains a failed socket. It runs only
 * after a relay has already failed, so it must not add noticeably to how long
 * a bad relay takes to report.
 */
const HTTPS_FALLBACK_TIMEOUT_MS = 5000;

/**
 * How long discovery lets a relay take to connect. It is not a setting of
 * ours: nostr-tools derives it from the page's wait when a query opens the
 * socket, by this rule. The discovery check uses the same budget, so a relay
 * too slow for a transfer cannot pass here.
 */
const DISCOVERY_CONNECT_TIMEOUT_MS = Math.max(
  DISCOVERY_PAGE_MAX_WAIT_MS * 0.8,
  DISCOVERY_PAGE_MAX_WAIT_MS - 1000,
);

const PIN_READ_BACK_SUB = 'pin-readback';
const CODE_READ_BACK_SUB = 'code-readback';
const DISCOVERY_SUB = 'discovery';

export type RelayProbeStatus = 'ok' | 'failed' | 'skipped';

export interface RelayProbeStep {
  /** What was attempted, in the order the transfer itself would attempt it. */
  label: string;
  status: RelayProbeStatus;
  /** Round-trip time, the relay's own rejection reason, or why it was skipped. */
  detail?: string;
}

/** One transfer method's requirements, checked end to end. */
export interface RelayCheck {
  /** The method this proves the relay can carry. */
  label: string;
  /** Every step passed. */
  passed: boolean;
  /** Time from the probe's start to this check's last step, or null if it failed. */
  rttMs: number | null;
  steps: RelayProbeStep[];
}

export interface RelayProbeResult {
  url: string;
  /** Shared precondition: both checks need this same socket. */
  connect: RelayProbeStep;
  /** PIN Exchange signaling: both signaling kinds written, rendezvous read back. */
  pinExchange: RelayCheck;
  /** Code Exchange's encrypted control channel: a chunk-kind write read back. */
  codeExchange: RelayCheck;
}

/**
 * Does this relay actually work — and for which transfer method?
 *
 * The two methods ask different things of a relay, so one verdict cannot
 * answer for both. PIN Exchange puts the peers in touch over the signaling
 * kinds: a retained kind-4243 rendezvous and an ephemeral kind-24243
 * handshake. Code Exchange carries no signaling on a relay at all — the code
 * is hand-carried — but its relay fallback runs an encrypted control channel
 * over the chunk kind. Nothing makes a relay treat those alike: an allowlist
 * can name one set of kinds and not the other, the control event is far
 * larger, and a rendezvous has to be retained where an addressable chunk is
 * replaced. Every relay sampled so far has been all-or-nothing across the
 * three kinds, so this is a difference that can exist rather than one
 * observed in the wild — which is the point of measuring instead of assuming.
 * A relay that is simply reachable proves neither: it can accept the
 * connection and still refuse the kinds, or acknowledge a write and never
 * serve it.
 *
 * So both suites run over one socket, under one throwaway key, in the shapes
 * production uses. What a relay can carry is then a fact about that relay
 * rather than a guess from whichever transfer happened to touch it last.
 *
 * Clearnet only, deliberately. The anonymous pool's relays are onion services
 * that must be reached through Tor, and probing them from here would open the
 * sockets that mode exists to avoid.
 */
export async function probeSignalingRelay(
  url: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<RelayProbeResult> {
  const result = await runSocketProbe(url, timeoutMs);
  if (result.connect.status === 'failed') {
    result.connect.detail = await describeConnectFailure(
      url,
      result.connect.detail,
    );
  }
  return result;
}

/**
 * Why did the socket fail? A browser deliberately withholds that from page
 * script — every failure arrives as close code 1006 with no reason, so the
 * diagnosis the console shows a human is exactly what this page cannot read.
 *
 * Asking for the relay's NIP-11 document over plain HTTPS recovers the useful
 * half of it: a host that answers is up and refusing the upgrade, while one
 * that cannot be reached at all is a DNS, TLS, or connectivity problem. NIP-11
 * requires relays to allow cross-origin reads, so a working relay answers.
 */
async function describeConnectFailure(
  url: string,
  socketDetail: string | undefined,
): Promise<string> {
  // A reason the socket actually gave (outside a browser) beats anything
  // inferred, so it stands on its own.
  const generic =
    !socketDetail || /^closed \(code |^connection failed$/.test(socketDetail);
  const prefix = generic
    ? t({ en: 'WebSocket refused', es: 'WebSocket rechazado' })
    : socketDetail;
  const https = new URL(url);
  https.protocol = 'https:';
  try {
    const response = await fetch(https.toString(), {
      headers: { Accept: 'application/nostr+json' },
      signal: AbortSignal.timeout(HTTPS_FALLBACK_TIMEOUT_MS),
    });
    return t({
      en: `${prefix} · host answers HTTPS ${response.status}`,
      es: `${prefix} · el host responde por HTTPS ${response.status}`,
    });
  } catch {
    return t({
      en: `${prefix} · host unreachable over HTTPS too (DNS, TLS, or blocked)`,
      es: `${prefix} · el host tampoco es accesible por HTTPS (DNS, TLS o bloqueado)`,
    });
  }
}

interface ProbeEvents {
  rendezvous: Event;
  handshake: Event;
  chunk: Event;
  publicKey: string;
  /** `d` tag of the rendezvous, so the read-back filter can name it. */
  marker: string;
  /** `d` tag of the control-channel event. */
  chunkDTag: string;
  /** Encoded content of the control event, to compare what comes back against. */
  chunkContent: string;
}

/**
 * Build all three events under one throwaway key, in the shapes production
 * publishes. The control event goes through the real chunk codec
 * (`buildProbeEvent`, AES-GCM then Z85) rather than a stand-in, so what the
 * relay sees — kind, tags, encoding, size — is what a real transfer would put
 * on it, and stays that way if the codec changes.
 */
async function buildProbeEvents(): Promise<ProbeEvents> {
  const { secretKey, publicKey } = generateEphemeralKeys();
  try {
    const createdAt = Math.floor(Date.now() / 1000);
    const marker = `probe:${publicKey.slice(0, 16)}`;
    // The production shapes, minus anything PIN-derived: a probe must not put
    // a guessable rendezvous on a relay, and nothing here needs to be one.
    const rendezvous = finalizeEvent(
      {
        kind: EVENT_KIND_RENDEZVOUS,
        created_at: createdAt,
        tags: [
          ['d', marker],
          ['expiration', String(createdAt + PROBE_EXPIRATION_SEC)],
        ],
        content: marker,
      },
      secretKey,
    );
    const handshake = finalizeEvent(
      {
        kind: EVENT_KIND_DATA_TRANSFER,
        created_at: createdAt,
        tags: [['d', marker]],
        content: marker,
      },
      secretKey,
    );

    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const aesKey = await crypto.subtle.importKey(
      'raw',
      keyBytes as BufferSource,
      'AES-GCM',
      false,
      ['encrypt'],
    );
    wipeBufferSource(keyBytes);
    // CONTROL_PROBE_BYTES, not a full chunk: the control channel is what Code
    // Exchange needs a relay for, and it is what `resolveTransferRelays`
    // probes with, so this asks the same question of the same relay.
    const payload = crypto.getRandomValues(new Uint8Array(CONTROL_PROBE_BYTES));
    const chunkContent = await encodeChunkContent(
      aesKey,
      payload,
      chunkAad('probe', 0, 1),
    );
    const { event: chunk, dTag: chunkDTag } = buildProbeEvent(
      secretKey,
      chunkContent,
    );

    return {
      rendezvous,
      handshake,
      chunk,
      publicKey,
      marker,
      chunkDTag,
      chunkContent,
    };
  } finally {
    wipeBufferSource(secretKey);
  }
}

async function runSocketProbe(
  url: string,
  timeoutMs: number,
): Promise<RelayProbeResult> {
  const events = await buildProbeEvents();
  return new Promise((resolve) => {
    const started = Date.now();
    const connect: RelayProbeStep = {
      label: t({ en: 'connect', es: 'conectar' }),
      status: 'skipped',
    };
    const writeRendezvous: RelayProbeStep = {
      label: t({
        en: `write kind ${EVENT_KIND_RENDEZVOUS} (rendezvous)`,
        es: `escribir kind ${EVENT_KIND_RENDEZVOUS} (rendezvous)`,
      }),
      status: 'skipped',
    };
    const writeHandshake: RelayProbeStep = {
      label: t({
        en: `write kind ${EVENT_KIND_DATA_TRANSFER} (handshake)`,
        es: `escribir kind ${EVENT_KIND_DATA_TRANSFER} (negociación)`,
      }),
      status: 'skipped',
    };
    const readRendezvous: RelayProbeStep = {
      label: t({
        en: 'read the rendezvous back',
        es: 'volver a leer el rendezvous',
      }),
      status: 'skipped',
    };
    const writeControl: RelayProbeStep = {
      label: t({
        en: `write kind ${events.chunk.kind} (control message)`,
        es: `escribir kind ${events.chunk.kind} (mensaje de control)`,
      }),
      status: 'skipped',
    };
    const readControl: RelayProbeStep = {
      label: t({
        en: 'read the control message back',
        es: 'volver a leer el mensaje de control',
      }),
      status: 'skipped',
    };
    const pinSteps = [writeRendezvous, writeHandshake, readRendezvous];
    const codeSteps = [writeControl, readControl];
    const steps = [connect, ...pinSteps, ...codeSteps];

    // When each suite finished, so a check that passes early is not charged
    // for the other one still running.
    let pinMs: number | null = null;
    let codeMs: number | null = null;
    const noteIfDone = (own: RelayProbeStep[], set: (ms: number) => void) => {
      if (own.every((step) => step.status === 'ok')) set(Date.now() - started);
    };

    let settled = false;
    let opened = false;
    let socket: WebSocket | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // A socket that never opened has nothing to close.
      }
      const check = (
        label: string,
        own: RelayProbeStep[],
        rttMs: number | null,
      ): RelayCheck => {
        const passed =
          connect.status === 'ok' && own.every((step) => step.status === 'ok');
        return { label, passed, rttMs: passed ? rttMs : null, steps: own };
      };
      resolve({
        url,
        connect,
        pinExchange: check(
          t({
            en: 'PIN Exchange signaling',
            es: 'Señalización del Intercambio por PIN',
          }),
          pinSteps,
          pinMs,
        ),
        codeExchange: check(
          t({
            en: 'Code Exchange control',
            es: 'Control del Intercambio por código',
          }),
          codeSteps,
          codeMs,
        ),
      });
    };
    const timer = setTimeout(() => {
      for (const step of steps) {
        if (step.status !== 'skipped' || step.detail) continue;
        // Same rule as a close: a socket that never opened leaves one
        // problem, not six. Only steps that had a socket to run on can be
        // said to have timed out.
        const attempted = step === connect || opened;
        step.status = attempted ? 'failed' : 'skipped';
        step.detail = attempted
          ? t({ en: 'timed out', es: 'tiempo agotado' })
          : t({ en: 'not attempted', es: 'no se intentó' });
      }
      finish();
    }, timeoutMs);

    try {
      socket = new WebSocket(url);
    } catch (error) {
      connect.status = 'failed';
      connect.detail =
        error instanceof Error
          ? error.message
          : t({ en: 'refused', es: 'rechazado' });
      finish();
      return;
    }

    const send = (frame: unknown) => socket?.send(JSON.stringify(frame));

    socket.onopen = () => {
      opened = true;
      connect.status = 'ok';
      connect.detail = `${Date.now() - started}ms`;
      send(['EVENT', events.rendezvous]);
      send(['EVENT', events.handshake]);
      send(['EVENT', events.chunk]);
    };

    socket.onerror = () => {
      // Browsers withhold the reason from page script, so this only records
      // that the socket failed; the close event follows with what detail
      // there is and overwrites this with the better text.
      if (connect.status === 'skipped') {
        connect.status = 'failed';
        connect.detail = 'connection failed';
      }
    };

    socket.onclose = (event) => {
      if (!opened) {
        connect.status = 'failed';
        // English on purpose: `describeConnectFailure` recognizes this text
        // as saying nothing and puts its own translated wording in its place.
        connect.detail = event.reason || `closed (code ${event.code})`;
      }
      // A reason the relay gave is its own words and stays as sent; the one
      // made up here for a silent close is ours, so it is translated.
      const reason =
        event.reason ||
        t({
          en: `closed (code ${event.code})`,
          es: `cerrado (código ${event.code})`,
        });
      for (const step of steps) {
        if (step === connect || step.status !== 'skipped' || step.detail) {
          continue;
        }
        // A step the socket outlived genuinely failed; one that never got a
        // socket to run on was not attempted, and saying it "failed" would
        // report six problems where the relay has one.
        step.status = opened ? 'failed' : 'skipped';
        step.detail = opened
          ? reason
          : t({ en: 'not attempted', es: 'no se intentó' });
      }
      finish();
    };

    socket.onmessage = (message) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(message.data));
      } catch {
        return;
      }
      if (!Array.isArray(frame)) return;
      const [type] = frame as [string, ...unknown[]];

      if (type === 'OK') {
        const [, id, accepted, reason] = frame as [
          string,
          string,
          boolean,
          string | undefined,
        ];
        const write =
          id === events.rendezvous.id
            ? writeRendezvous
            : id === events.handshake.id
              ? writeHandshake
              : id === events.chunk.id
                ? writeControl
                : null;
        if (!write) return;
        write.status = accepted ? 'ok' : 'failed';
        write.detail = accepted
          ? undefined
          : reason || t({ en: 'rejected', es: 'rechazado' });

        // Only a write that landed can be read back; a refused one leaves the
        // read with nothing to prove.
        if (id === events.rendezvous.id) {
          if (accepted) {
            send([
              'REQ',
              PIN_READ_BACK_SUB,
              {
                kinds: [EVENT_KIND_RENDEZVOUS],
                authors: [events.publicKey],
                '#d': [events.marker],
                limit: 1,
              },
            ]);
          } else {
            readRendezvous.status = 'skipped';
            readRendezvous.detail = t({
              en: 'the write was refused',
              es: 'se rechazó la escritura',
            });
          }
        } else if (id === events.chunk.id) {
          if (accepted) {
            send([
              'REQ',
              CODE_READ_BACK_SUB,
              {
                kinds: [events.chunk.kind],
                authors: [events.publicKey],
                '#d': [events.chunkDTag],
                limit: 1,
              },
            ]);
          } else {
            readControl.status = 'skipped';
            readControl.detail = t({
              en: 'the write was refused',
              es: 'se rechazó la escritura',
            });
          }
        }
        noteIfDone(pinSteps, (ms) => {
          pinMs = ms;
        });
        noteIfDone(codeSteps, (ms) => {
          codeMs = ms;
        });
      } else if (type === 'EVENT') {
        const [, subscription, event] = frame as [
          string,
          string,
          { id?: string; content?: string },
        ];
        if (
          subscription === PIN_READ_BACK_SUB &&
          event?.id === events.rendezvous.id
        ) {
          readRendezvous.status = 'ok';
          noteIfDone(pinSteps, (ms) => {
            pinMs = ms;
          });
        } else if (subscription === CODE_READ_BACK_SUB) {
          if (event?.id !== events.chunk.id) return;
          // Byte-identical content is the whole test: the codec round trip is
          // already proven locally, so what is in question is whether the
          // relay stored and served the payload intact.
          const intact = event.content === events.chunkContent;
          readControl.status = intact ? 'ok' : 'failed';
          if (!intact) {
            readControl.detail = t({
              en: 'served altered content',
              es: 'sirvió contenido alterado',
            });
          }
          noteIfDone(codeSteps, (ms) => {
            codeMs = ms;
          });
        }
      } else if (type === 'EOSE') {
        const [, subscription] = frame as [string, string];
        const read =
          subscription === PIN_READ_BACK_SUB
            ? readRendezvous
            : subscription === CODE_READ_BACK_SUB
              ? readControl
              : null;
        if (read?.status === 'skipped' && !read.detail) {
          read.status = 'failed';
          // The relay acknowledged the write and then did not serve it: the
          // failure a connect-only check can never see.
          read.detail = t({
            en: 'acknowledged but not served',
            es: 'confirmado pero no servido',
          });
        }
      } else if (type === 'CLOSED') {
        const [, subscription, reason] = frame as [
          string,
          string,
          string | undefined,
        ];
        const read =
          subscription === PIN_READ_BACK_SUB
            ? readRendezvous
            : subscription === CODE_READ_BACK_SUB
              ? readControl
              : null;
        if (read?.status === 'skipped') {
          read.status = 'failed';
          read.detail =
            reason ||
            t({ en: 'subscription refused', es: 'suscripción rechazada' });
        }
      }

      // Done once nothing is still outstanding.
      if (steps.every((step) => step.status !== 'skipped' || step.detail)) {
        finish();
      }
    };
  });
}

export interface DiscoveryProbeResult {
  url: string;
  connect: RelayProbeStep;
  /** One page of NIP-66 relay discovery, judged the way a transfer judges it. */
  discovery: RelayCheck;
}

/**
 * Does this relay serve relay discovery?
 *
 * A discovery relay is asked for nothing a signaling relay is: it is never
 * written to, and carries neither a handshake nor a chunk. A transfer only
 * reads NIP-66 relay-discovery events from it, to learn which relays exist
 * before it probes them. So the write-and-read-back suites say nothing about
 * it, and this asks the one question that matters instead: the first page a
 * transfer requests, counted for the relay URLs in it that a transfer could
 * go on to probe.
 *
 * The verdict follows the rule discovery itself applies. Events are kept only
 * if their signature verifies, as the transfer's pool keeps them; a page cut
 * short still counts for what arrived, as it does there; and a page that
 * names no relay outside the two hardcoded pools fails, because that is what
 * sends discovery back to the signaling relays.
 */
export async function probeDiscoveryRelay(
  url: string,
  timeoutMs: number = DISCOVERY_CONNECT_TIMEOUT_MS,
  queryWaitMs: number = DISCOVERY_PAGE_MAX_WAIT_MS,
): Promise<DiscoveryProbeResult> {
  const result = await runDiscoveryProbe(url, timeoutMs, queryWaitMs);
  if (result.connect.status === 'failed') {
    result.connect.detail = await describeConnectFailure(
      url,
      result.connect.detail,
    );
  }
  return result;
}

async function runDiscoveryProbe(
  url: string,
  timeoutMs: number,
  queryWaitMs: number,
): Promise<DiscoveryProbeResult> {
  return await new Promise((resolve) => {
    const started = Date.now();
    const connect: RelayProbeStep = {
      label: t({ en: 'connect', es: 'conectar' }),
      status: 'skipped',
    };
    const query: RelayProbeStep = {
      label: t({
        en: `query kind ${KIND_RELAY_DISCOVERY} (relay discovery)`,
        es: `consultar kind ${KIND_RELAY_DISCOVERY} (descubrimiento de relays)`,
      }),
      status: 'skipped',
    };
    const candidates: RelayProbeStep = {
      label: t({
        en: 'find usable relay URLs',
        es: 'encontrar URL de relays utilizables',
      }),
      status: 'skipped',
    };
    // The same exclusion discovery applies: neither hardcoded pool may end up
    // carrying chunks, so a page naming only those relays is an empty one.
    const excluded = new Set<string>([...NIP66_RELAYS, ...DEFAULT_RELAYS]);
    const events: Event[] = [];
    const eventCount = () =>
      events.length === 1
        ? t({ en: '1 event', es: '1 evento' })
        : t({
            en: `${events.length} events`,
            es: `${events.length} eventos`,
          });

    let settled = false;
    let opened = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout>;

    /**
     * The page ended without the relay saying it was complete. What arrived
     * still counts, exactly as it does for a transfer; only a page with
     * nothing in it failed.
     */
    const cutShort = (why: string) => {
      if (query.status !== 'skipped') return;
      query.status = events.length > 0 ? 'ok' : 'failed';
      query.detail = events.length > 0 ? `${eventCount()} · ${why}` : why;
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // A socket that never opened has nothing to close.
      }
      if (query.status === 'ok') {
        const usable = parseRelayCandidates(events).filter(
          (candidate) => !excluded.has(candidate),
        ).length;
        candidates.status = usable > 0 ? 'ok' : 'failed';
        candidates.detail =
          usable === 0
            ? t({ en: 'none usable', es: 'ninguno utilizable' })
            : usable === 1
              ? t({ en: '1 relay', es: '1 relay' })
              : t({ en: `${usable} relays`, es: `${usable} relays` });
      } else {
        // One problem reads as one problem: a page that never arrived has no
        // relays to judge.
        candidates.detail = opened
          ? t({ en: 'the query failed', es: 'la consulta falló' })
          : t({ en: 'not attempted', es: 'no se intentó' });
        if (!opened && !query.detail) {
          query.detail = t({ en: 'not attempted', es: 'no se intentó' });
        }
      }
      const passed =
        connect.status === 'ok' &&
        query.status === 'ok' &&
        candidates.status === 'ok';
      resolve({
        url,
        connect,
        discovery: {
          label: t({
            en: 'Relay discovery',
            es: 'Descubrimiento de relays',
          }),
          passed,
          rttMs: passed ? Date.now() - started : null,
          steps: [query, candidates],
        },
      });
    };

    timer = setTimeout(() => {
      connect.status = 'failed';
      connect.detail = t({ en: 'timed out', es: 'tiempo agotado' });
      finish();
    }, timeoutMs);

    try {
      socket = new WebSocket(url);
    } catch (error) {
      connect.status = 'failed';
      connect.detail =
        error instanceof Error
          ? error.message
          : t({ en: 'refused', es: 'rechazado' });
      finish();
      return;
    }

    socket.onopen = () => {
      opened = true;
      connect.status = 'ok';
      connect.detail = `${Date.now() - started}ms`;
      // From here the budget is the page's, the one discovery gives it.
      clearTimeout(timer);
      timer = setTimeout(() => {
        cutShort(t({ en: 'timed out', es: 'tiempo agotado' }));
        finish();
      }, queryWaitMs);
      socket?.send(
        JSON.stringify([
          'REQ',
          DISCOVERY_SUB,
          { kinds: [KIND_RELAY_DISCOVERY], limit: DISCOVERY_CANDIDATE_LIMIT },
        ]),
      );
    };

    socket.onerror = () => {
      if (connect.status === 'skipped') {
        connect.status = 'failed';
        connect.detail = 'connection failed';
      }
    };

    socket.onclose = (event) => {
      if (opened) {
        // A reason the relay gave is its own words and stays as sent; the
        // one made up here for a silent close is ours, so it is translated.
        cutShort(
          event.reason ||
            t({
              en: `closed (code ${event.code})`,
              es: `cerrado (código ${event.code})`,
            }),
        );
      } else {
        connect.status = 'failed';
        // English on purpose: `describeConnectFailure` recognizes this text
        // as saying nothing and puts its own translated wording in its place.
        connect.detail = event.reason || `closed (code ${event.code})`;
      }
      finish();
    };

    socket.onmessage = (message) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(message.data));
      } catch {
        return;
      }
      if (!Array.isArray(frame)) return;
      const [type, subscription] = frame as [string, unknown, ...unknown[]];
      if (subscription !== DISCOVERY_SUB || query.status !== 'skipped') return;

      if (type === 'EVENT') {
        const event = frame[2] as Event;
        // One page was asked for; anything past it is not an answer to this
        // query. And an event a transfer's pool would drop — wrong kind, bad
        // signature — is not one this relay can be credited with.
        if (
          events.length < DISCOVERY_CANDIDATE_LIMIT &&
          typeof event === 'object' &&
          event !== null &&
          validateEvent(event) &&
          event.kind === KIND_RELAY_DISCOVERY &&
          verifyEvent(event)
        ) {
          events.push(event);
        }
      } else if (type === 'EOSE') {
        query.status = 'ok';
        query.detail = eventCount();
        finish();
      } else if (type === 'CLOSED') {
        // The relay ended the subscription itself. Events it sent first are
        // kept, as a transfer keeps them; a subscription refused outright
        // sent none, and fails with the relay's reason.
        const reason = frame[2];
        cutShort(
          typeof reason === 'string' && reason
            ? reason
            : t({ en: 'subscription refused', es: 'suscripción rechazada' }),
        );
        finish();
      }
    };
  });
}

/** A relay URL typed or pasted by hand that could not be used. */
export interface RejectedRelayInput {
  /** Exactly what was typed, so the person can see which entry it was. */
  raw: string;
  reason: string;
}

export interface ParsedRelayInput {
  /** Canonical, deduplicated, in the order first seen. */
  relays: string[];
  rejected: RejectedRelayInput[];
}

/** Whitespace and commas both separate entries, so a pasted list just works. */
const INPUT_SEPARATORS = /[\s,]+/;

/**
 * Turn typed or pasted text into relay URLs to probe.
 *
 * Rejections are returned rather than dropped. Silently ignoring an entry is
 * the exact failure this page exists to cure: someone would type a relay,
 * watch it not appear, and have no way to tell a URL this app refused from a
 * relay that failed its probe.
 */
export function parseRelayInput(text: string): ParsedRelayInput {
  const relays: string[] = [];
  const rejected: RejectedRelayInput[] = [];
  const seen = new Set<string>();
  for (const token of text.split(INPUT_SEPARATORS)) {
    // Pasting from a source file or a JSON list brings the punctuation along.
    const raw = token.replace(/^["'[\]]+|["'[\],]+$/g, '').trim();
    if (!raw) continue;
    // A bare hostname is what people type, and a relay URL has exactly one
    // plausible scheme. This leniency belongs at the typed-input boundary and
    // nowhere else: `normalizeRelayUrl` also vets lists arriving from the
    // network, where guessing at what a malformed entry meant would be wrong.
    //
    // The dot is what keeps it from being too lenient. `wss://` in front of a
    // single word produces a URL this app would accept as a relay, so a
    // sentence typed into the box would come back as a list of hostnames to
    // probe; a public relay always has a dotted name.
    const candidate =
      raw.includes('://') || raw.includes('.') ? withScheme(raw) : raw;
    const url = normalizeRelayUrl(candidate);
    if (url === null) {
      rejected.push({ raw, reason: describeRejectedInput(candidate) });
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    relays.push(url);
  }
  return { relays, rejected };
}

function withScheme(raw: string): string {
  return raw.includes('://') ? raw : `wss://${raw}`;
}

function describeRejectedInput(candidate: string): string {
  let host: string;
  try {
    host = new URL(candidate).hostname;
  } catch {
    return t({ en: 'not a URL', es: 'no es una URL' });
  }
  if (host.endsWith('.onion')) {
    // Probing it from here would open the clearnet socket the anonymous mode
    // exists to avoid, so refusing it is the feature, not a gap.
    return t({
      en: 'onion relay — reachable only through Tor, so not checked here',
      es: 'relay onion: solo accesible a través de Tor, así que aquí no se comprueba',
    });
  }
  return t({
    en: 'not a usable wss:// relay URL',
    es: 'no es una URL de relay wss:// utilizable',
  });
}

/**
 * Probe a whole pool at once. Every relay is reported, in the order given,
 * whichever way it went — naming the failures is the point.
 */
export async function probeSignalingRelays(
  urls: readonly string[],
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<RelayProbeResult[]> {
  return await Promise.all(
    canonicalTargets(urls).map((url) => probeSignalingRelay(url, timeoutMs)),
  );
}

/** The discovery pool's counterpart: every relay reported, in the order given. */
export async function probeDiscoveryRelays(
  urls: readonly string[],
  timeoutMs: number = DISCOVERY_CONNECT_TIMEOUT_MS,
  queryWaitMs: number = DISCOVERY_PAGE_MAX_WAIT_MS,
): Promise<DiscoveryProbeResult[]> {
  return await Promise.all(
    canonicalTargets(urls).map((url) =>
      probeDiscoveryRelay(url, timeoutMs, queryWaitMs),
    ),
  );
}

function canonicalTargets(urls: readonly string[]): string[] {
  return [
    ...new Set(
      urls.map(normalizeRelayUrl).filter((url): url is string => url !== null),
    ),
  ];
}
