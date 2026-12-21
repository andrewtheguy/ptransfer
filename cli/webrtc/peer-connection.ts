import { createSocket, type Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import type {
  PeerConnection as Core,
  PeerConnectionEvent as CoreEvent,
  PeerConnectionOptions as CoreOptions,
} from '@andrewtheguy/str0m-wasm';
import type { PeerConnectionClass } from '@/lib/webrtc';
import { hostAddresses, type LocalAddress, socketAddress } from './addresses';
import {
  bindingRequest,
  parseStunUrl,
  readBindingResponse,
  type StunServer,
  TRANSACTION_ID_LENGTH,
  transactionKey,
} from './stun';

/**
 * The W3C `RTCPeerConnection` the shared code is written against, for data
 * channels, on top of `@andrewtheguy/str0m-wasm`.
 *
 * The wasm module is the WebRTC stack — ICE, DTLS, SCTP — and does no I/O.
 * This file is everything around it that needs the machine: the UDP sockets,
 * one per local address; the candidates, since str0m gathers none; the one
 * timer the module asks for; and the events, states and method names of the
 * W3C interface. The sockets are `node:dgram`'s rather than `Bun.udpSocket`'s
 * because only the former can ask the system for a larger receive buffer. Only what `src/lib` and the Tor client's Snowflake transport
 * use is here: one offer and answer per connection, data channels, no media,
 * no renegotiation and no ICE restart.
 */

/**
 * How much SCTP takes in before a send has to wait here: what it has queued
 * and what it has sent and the peer has not acknowledged. It has to be at
 * least what a long path holds in flight, which the peer's receive window
 * bounds — a megabyte from this stack, several from a browser — and 8 MiB
 * leaves room past either. A channel's `bufferedAmount` counts what SCTP
 * holds as well as what waits beyond it, so a sender that paces itself by
 * that count seldom fills this.
 */
const SEND_BUFFER_BYTES = 8 * 1024 * 1024;

/** The largest message accepted, which is what a browser advertises too. */
const MAX_MESSAGE_BYTES = 256 * 1024;

/**
 * How long reflexive candidates are waited for. A server that has not
 * answered three requests by then is not going to.
 */
const STUN_TIMEOUT_MS = 3000;
/** When a Binding request is sent again, from the first one. */
const STUN_RESEND_MS = [250, 750, 1750];
/**
 * How long the other sockets get once one has its reflexive address. An
 * interface with no route out never answers, and the candidates should not
 * wait the whole timeout for it.
 */
const STUN_STRAGGLER_MS = 250;

/**
 * How long a connection that had been up may stay disconnected before it is
 * called failed, which is what a browser allows.
 */
const DISCONNECTED_FAILS_MS = 30_000;

/**
 * How long a connection that has never been up may have no pair left to try
 * before it is called failed. str0m says there is none the moment the
 * candidates it has pair with nothing, which is also how things stand between
 * two candidates arriving — an IPv6 one, to a side with IPv4 alone, and then
 * the IPv4 one — and while this side's sockets are still being bound.
 */
const UNCONNECTED_FAILS_MS = 1000;

/**
 * Datagrams a socket may have waiting for room in the system's send buffer;
 * more are dropped.
 */
const SOCKET_BACKLOG = 2048;

/**
 * The receive buffer asked of the system for each socket, largest first: a
 * system refuses a size over its limit or grants less, and what it grants is
 * what there is. Two megabytes holds all a peer may have in flight, which is
 * the megabyte of receive window SCTP advertises plus what the system counts
 * for each datagram on top of its bytes.
 */
const RECEIVE_BUFFER_BYTES = [2 * 1024 * 1024, 1024 * 1024, 512 * 1024];

/**
 * How long the module is given received datagrams before the event loop gets
 * to read the sockets again.
 *
 * The module runs on the thread that reads the sockets, and working through
 * a datagram takes longer than receiving one, many times longer in the first
 * half second, before the runtime has compiled the module's hot paths. A
 * sender in slow start doubles what it has in flight until something is lost,
 * so the system's buffer for a socket overflows while this thread is busy,
 * and SCTP recovers from a burst of losses by waiting a second for its
 * retransmission timer. Taking a datagram off the socket is cheap, so they
 * are taken as they arrive and worked through a millisecond at a time, which
 * leaves the system's buffer only the time one call into the module takes to
 * cover.
 */
const RECEIVE_SLICE_MS = 1;

/**
 * Received datagrams kept waiting for the module; more are dropped, as a full
 * socket buffer would drop them. A peer keeps no more in flight than the
 * megabyte of receive window SCTP advertises, so only a flood gets this far.
 */
const RECEIVE_BACKLOG = 8192;

type CoreClass = new (options: CoreOptions) => Core;

type Listener = (event: Event) => unknown;

/**
 * An `EventTarget` with `on<event>` properties: assigning one replaces the
 * listener the last assignment added, as the attribute of a DOM object does.
 *
 * `Self` and `EventMap` give `addEventListener` the typed form the W3C
 * interfaces declare, beside the plain one `EventTarget` has.
 */
class Target<Self, EventMap> extends EventTarget {
  constructor(types: readonly (keyof EventMap & string)[]) {
    super();
    for (const type of types) {
      let current: Listener | null = null;
      Object.defineProperty(this, `on${type}`, {
        enumerable: true,
        get: () => current,
        set: (value: unknown) => {
          if (current) super.removeEventListener(type, current);
          current = typeof value === 'function' ? (value as Listener) : null;
          if (current) super.addEventListener(type, current);
        },
      });
    }
  }

  addEventListener<K extends keyof EventMap & string>(
    type: K,
    listener: (this: Self, ev: EventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListener | EventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: unknown,
    options?: boolean | AddEventListenerOptions,
  ): void {
    super.addEventListener(type, listener as EventListener, options);
  }

  removeEventListener<K extends keyof EventMap & string>(
    type: K,
    listener: (this: Self, ev: EventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListener | EventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: unknown,
    options?: boolean | EventListenerOptions,
  ): void {
    super.removeEventListener(type, listener as EventListener, options);
  }
}

function invalidState(message: string): Error {
  return new DOMException(message, 'InvalidStateError');
}

/**
 * The outcome of `use` as a promise, a throw included. The W3C methods are
 * asynchronous and fail by rejecting; the module underneath answers at once.
 */
function settled<T>(use: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(use());
  });
}

const CHANNEL_EVENTS = [
  'open',
  'message',
  'bufferedamountlow',
  'error',
  'closing',
  'close',
] as const;

const CONNECTION_EVENTS = [
  'connectionstatechange',
  'datachannel',
  'icecandidate',
  'iceconnectionstatechange',
  'icegatheringstatechange',
] as const;

/** What a data channel needs of the connection it belongs to. */
interface ChannelOwner {
  send(channel: number, data: string | Uint8Array): void;
  bufferedAmount(channel: number): number;
  setThreshold(channel: number, threshold: number): void;
  closeChannel(channel: number): void;
}

interface ChannelInfo {
  label: string;
  ordered: boolean;
  maxPacketLifeTime: number | null;
  maxRetransmits: number | null;
  protocol: string;
  negotiated: boolean;
  id: number | null;
}

class DataChannel
  extends Target<RTCDataChannel, RTCDataChannelEventMap>
  implements RTCDataChannel
{
  declare onopen: ((this: RTCDataChannel, ev: Event) => unknown) | null;
  declare onmessage: ((ev: MessageEvent) => unknown) | null;
  declare onbufferedamountlow: ((ev: Event) => unknown) | null;
  declare onerror: ((ev: Event) => unknown) | null;
  declare onclosing: ((ev: Event) => unknown) | null;
  declare onclose: ((ev: Event) => unknown) | null;

  binaryType: BinaryType = 'arraybuffer';
  readonly label: string;
  readonly ordered: boolean;
  readonly maxPacketLifeTime: number | null;
  readonly maxRetransmits: number | null;
  readonly protocol: string;
  readonly negotiated: boolean;
  readonly id: number | null;

  readonly #owner: ChannelOwner;
  readonly #number: number;
  #state: RTCDataChannelState = 'connecting';
  #threshold = 0;
  /** `bufferedAmount` as it stood when the connection went away. */
  #lastBuffered: number | null = null;

  constructor(owner: ChannelOwner, number: number, info: ChannelInfo) {
    super(CHANNEL_EVENTS);
    this.#owner = owner;
    this.#number = number;
    this.label = info.label;
    this.ordered = info.ordered;
    this.maxPacketLifeTime = info.maxPacketLifeTime;
    this.maxRetransmits = info.maxRetransmits;
    this.protocol = info.protocol;
    this.negotiated = info.negotiated;
    this.id = info.id;
  }

  get readyState(): RTCDataChannelState {
    return this.#state;
  }

  get bufferedAmount(): number {
    return this.#lastBuffered ?? this.#owner.bufferedAmount(this.#number);
  }

  get bufferedAmountLowThreshold(): number {
    return this.#threshold;
  }

  set bufferedAmountLowThreshold(threshold: number) {
    this.#threshold = threshold;
    if (this.#lastBuffered === null) {
      this.#owner.setThreshold(this.#number, threshold);
    }
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    if (this.#state !== 'open') {
      throw invalidState(`The data channel is ${this.#state}, not open`);
    }
    if (typeof data === 'string') {
      this.#owner.send(this.#number, data);
    } else if (ArrayBuffer.isView(data)) {
      this.#owner.send(
        this.#number,
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      );
    } else if (data instanceof ArrayBuffer) {
      this.#owner.send(this.#number, new Uint8Array(data));
    } else {
      // A Blob is read asynchronously, which would let a later send overtake
      // it. Nothing here sends one.
      throw new TypeError('This data channel sends strings and bytes only');
    }
  }

  close(): void {
    if (this.#state === 'closing' || this.#state === 'closed') return;
    this.#state = 'closing';
    this.#owner.closeChannel(this.#number);
  }

  /** The channel is open: from the connection, once. */
  opened(): void {
    if (this.#state !== 'connecting') return;
    this.#state = 'open';
    this.dispatchEvent(new Event('open'));
  }

  received(data: string | Uint8Array): void {
    if (this.#state !== 'open') return;
    const payload =
      typeof data === 'string'
        ? data
        : this.binaryType === 'blob'
          ? new Blob([data as Uint8Array<ArrayBuffer>])
          : data.buffer;
    this.dispatchEvent(new MessageEvent('message', { data: payload }));
  }

  bufferedAmountLow(): void {
    if (this.#state === 'open') {
      this.dispatchEvent(new Event('bufferedamountlow'));
    }
  }

  failed(message: string): void {
    if (this.#state === 'closed') return;
    this.dispatchEvent(Object.assign(new Event('error'), { message }));
  }

  /**
   * The channel is closed, by either side or with the connection. `buffered`
   * is given when the connection itself is going, after which there is
   * nothing left to ask.
   */
  closed(buffered?: number): void {
    if (buffered !== undefined) this.#lastBuffered ??= buffered;
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

interface BoundSocket {
  udp: Socket;
  local: LocalAddress;
  port: number;
  /** Whether a STUN server has answered a request from this socket. */
  reflexive: boolean;
}

/** `candidate:… <address> <port> typ …`: the address is the fifth field. */
function candidateAddress(candidate: string): string {
  return candidate.trim().split(/\s+/)[4] ?? '';
}

function stunServers(configuration: RTCConfiguration): StunServer[] {
  const servers: StunServer[] = [];
  for (const server of configuration.iceServers ?? []) {
    for (const url of [server.urls].flat()) {
      const parsed = parseStunUrl(url);
      if (parsed) servers.push(parsed);
    }
  }
  return servers;
}

/**
 * The `RTCPeerConnection` class over a loaded wasm module. A function rather
 * than a class of its own because the module is loaded asynchronously and a
 * W3C constructor takes only its configuration.
 */
export function peerConnectionClass(Core: CoreClass): PeerConnectionClass {
  class PeerConnection
    extends Target<RTCPeerConnection, RTCPeerConnectionEventMap>
    implements RTCPeerConnection
  {
    declare onconnectionstatechange:
      | ((this: RTCPeerConnection, ev: Event) => unknown)
      | null;
    declare ondatachannel:
      | ((this: RTCPeerConnection, ev: RTCDataChannelEvent) => unknown)
      | null;
    declare onicecandidate:
      | ((this: RTCPeerConnection, ev: RTCPeerConnectionIceEvent) => unknown)
      | null;
    declare oniceconnectionstatechange:
      | ((this: RTCPeerConnection, ev: Event) => unknown)
      | null;
    declare onicegatheringstatechange:
      | ((this: RTCPeerConnection, ev: Event) => unknown)
      | null;

    #core: Core | null;
    readonly #servers: StunServer[];
    readonly #sockets: BoundSocket[] = [];
    readonly #channels = new Map<number, DataChannel>();
    readonly #owner: ChannelOwner;

    #connectionState: RTCPeerConnectionState = 'new';
    #iceConnectionState: RTCIceConnectionState = 'new';
    #iceGatheringState: RTCIceGatheringState = 'new';
    /** Whether ICE and DTLS have both been up at some point. */
    #everConnected = false;
    #failTimer: ReturnType<typeof setTimeout> | undefined;

    #offer: string | null = null;
    #answer: string | null = null;
    #localType: 'offer' | 'answer' | null = null;
    /** The local description as it stood when the connection closed. */
    #lastLocalSdp: string | null = null;
    #remoteDescription: RTCSessionDescription | null = null;

    #pumping = false;
    #timer: ReturnType<typeof setTimeout> | undefined;
    /** When `#timer` fires, on the `performance.now()` clock. */
    #timerAt = 0;

    /** Datagrams off the sockets that the module has not been given yet. */
    #inbox: [number, Uint8Array, number, string][] = [];
    /** Where in `#inbox` the next datagram to hand over is. */
    #inboxNext = 0;
    #draining = false;

    #gathering = false;
    /** Binding requests waiting for an answer, by transaction id. */
    readonly #stunPending = new Map<string, number>();
    #stunTimers: ReturnType<typeof setTimeout>[] = [];

    constructor(configuration: RTCConfiguration = {}) {
      super(CONNECTION_EVENTS);
      this.#servers = stunServers(configuration);
      this.#core = new Core({
        transmit: (socket, address, port, datagram) =>
          this.#transmit(socket, address, port, datagram),
        sendBufferBytes: SEND_BUFFER_BYTES,
        maxMessageBytes: MAX_MESSAGE_BYTES,
      });
      this.#owner = {
        send: (channel, data) =>
          this.#call((core) =>
            typeof data === 'string'
              ? core.sendText(channel, data)
              : core.send(channel, data),
          ),
        bufferedAmount: (channel) => this.#core?.bufferedAmount(channel) ?? 0,
        setThreshold: (channel, threshold) => {
          this.#core?.setBufferedAmountLowThreshold(channel, threshold);
        },
        closeChannel: (channel) => {
          if (this.#core) this.#call((core) => core.closeChannel(channel));
        },
      };
    }

    get connectionState(): RTCPeerConnectionState {
      return this.#connectionState;
    }

    get iceConnectionState(): RTCIceConnectionState {
      return this.#iceConnectionState;
    }

    get iceGatheringState(): RTCIceGatheringState {
      return this.#iceGatheringState;
    }

    /**
     * This side's description with the candidates gathered so far written
     * into it, which is what a peer that is sent no candidates separately
     * reads once gathering is complete.
     */
    get localDescription(): RTCSessionDescription | null {
      if (!this.#localType) return null;
      const sdp =
        this.#core?.localDescription(this.#iceGatheringState === 'complete') ??
        this.#lastLocalSdp;
      return sdp ? { type: this.#localType, sdp } : null;
    }

    get remoteDescription(): RTCSessionDescription | null {
      return this.#remoteDescription;
    }

    createDataChannel(
      label: string,
      init: RTCDataChannelInit = {},
    ): RTCDataChannel {
      const negotiated = init.negotiated === true;
      if (negotiated && init.id === undefined) {
        throw new TypeError('A negotiated data channel needs an id');
      }
      const info: ChannelInfo = {
        label,
        ordered: init.ordered ?? true,
        maxPacketLifeTime: init.maxPacketLifeTime ?? null,
        maxRetransmits: init.maxRetransmits ?? null,
        protocol: init.protocol ?? '',
        negotiated,
        id: negotiated ? (init.id ?? null) : null,
      };
      const number = this.#call((core) =>
        core.createDataChannel(
          info.label,
          info.ordered,
          info.maxPacketLifeTime ?? undefined,
          info.maxRetransmits ?? undefined,
          info.protocol,
          info.id ?? undefined,
        ),
      );
      const channel = new DataChannel(this.#owner, number, info);
      this.#channels.set(number, channel);
      return channel;
    }

    createOffer(): Promise<RTCSessionDescriptionInit> {
      return settled(() => {
        this.#offer ??= this.#call((core) => core.createOffer());
        return { type: 'offer', sdp: this.#offer };
      });
    }

    createAnswer(): Promise<RTCSessionDescriptionInit> {
      return settled(() => {
        if (this.#answer === null) {
          throw invalidState('There is no offer to answer');
        }
        return { type: 'answer', sdp: this.#answer };
      });
    }

    async setLocalDescription(
      description?: RTCSessionDescriptionInit,
    ): Promise<void> {
      const type = description?.type ?? (this.#answer ? 'answer' : 'offer');
      if (type === 'offer') {
        await this.createOffer();
      } else if (type === 'answer') {
        await this.createAnswer();
      } else {
        throw new TypeError(`A ${type} description is not supported`);
      }
      this.#localType = type;
      // On a later turn, so the candidates follow the description out, as
      // they do from a browser.
      setTimeout(() => void this.#gather(), 0);
    }

    setRemoteDescription(
      description: RTCSessionDescriptionInit,
    ): Promise<void> {
      return settled(() => {
        const sdp = description.sdp ?? '';
        if (description.type === 'offer') {
          // str0m answers as it accepts; `createAnswer` hands the answer out.
          this.#answer = this.#call((core) => core.acceptOffer(sdp));
        } else if (description.type === 'answer') {
          this.#call((core) => core.acceptAnswer(sdp));
        } else {
          throw new TypeError(
            `A ${description.type} description is not supported`,
          );
        }
        this.#remoteDescription = { type: description.type, sdp };
      });
    }

    addIceCandidate(candidate?: RTCIceCandidateInit): Promise<void> {
      return settled(() => {
        const line = candidate?.candidate;
        if (!line) return;
        // A browser hides its local addresses behind mDNS names. Nothing here
        // resolves them, and nothing is lost: the pair forms when that peer's
        // check arrives from the address the name stood for.
        if (candidateAddress(line).endsWith('.local')) return;
        this.#call((core) => core.addRemoteCandidate(line));
      });
    }

    close(): void {
      const core = this.#core;
      if (!core) return;
      this.#lastLocalSdp = this.localDescription?.sdp ?? null;
      const buffered = new Map<number, number>();
      for (const number of this.#channels.keys()) {
        buffered.set(number, core.bufferedAmount(number));
      }
      // The datagrams that tell the peer are handed to the sockets during
      // this call.
      core.close();
      this.#release();
      this.#connectionState = 'closed';
      this.#iceConnectionState = 'closed';
      const channels = [...this.#channels.entries()];
      queueMicrotask(() => {
        for (const [number, channel] of channels) {
          channel.closed(buffered.get(number) ?? 0);
        }
      });
    }

    /** Call into the wasm module, then deliver what the call queued. */
    #call<T>(use: (core: Core) => T): T {
      const core = this.#core;
      if (!core) throw invalidState('The peer connection is closed');
      try {
        return use(core);
      } finally {
        this.#pump();
      }
    }

    /**
     * Deliver the module's events and arm its timer. A handler that calls
     * back in — a message answered with a send — finds the pump running and
     * leaves the events its call queued to the loop already going.
     */
    #pump(): void {
      if (this.#pumping) return;
      this.#pumping = true;
      try {
        for (;;) {
          const event = this.#core?.nextEvent();
          if (!event) break;
          this.#deliver(event);
        }
      } finally {
        this.#pumping = false;
      }
      this.#arm();
    }

    #arm(): void {
      const wait = this.#core?.timeoutMs();
      if (wait === undefined) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        return;
      }
      const at = performance.now() + wait;
      // A timer already due no later is left alone: telling the module the
      // time early is harmless, and re-arming on every datagram is not free.
      if (this.#timer !== undefined && this.#timerAt <= at) return;
      clearTimeout(this.#timer);
      this.#timerAt = at;
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        if (this.#core) this.#call((core) => core.handleTimeout());
      }, wait);
    }

    #deliver(event: CoreEvent): void {
      switch (event.type) {
        case 'icestate':
          this.#iceStateChanged(event.state);
          break;
        case 'connected':
          this.#everConnected = true;
          this.#setConnectionState('connected');
          break;
        case 'open': {
          let channel = this.#channels.get(event.channel);
          if (!channel) {
            channel = new DataChannel(this.#owner, event.channel, {
              label: event.label,
              ordered: event.ordered,
              maxPacketLifeTime: event.maxPacketLifeTime,
              maxRetransmits: event.maxRetransmits,
              protocol: event.protocol,
              negotiated: event.negotiated,
              id: null,
            });
            this.#channels.set(event.channel, channel);
            this.dispatchEvent(
              Object.assign(new Event('datachannel'), { channel }),
            );
          }
          channel.opened();
          break;
        }
        case 'message':
          this.#channels.get(event.channel)?.received(event.data);
          break;
        case 'bufferedamountlow':
          this.#channels.get(event.channel)?.bufferedAmountLow();
          break;
        case 'error': {
          // What the channel still held is gone, so it cannot go on.
          const channel = this.#channels.get(event.channel);
          channel?.failed(event.message);
          channel?.close();
          break;
        }
        case 'close':
          this.#channels.get(event.channel)?.closed();
          break;
        case 'closed':
          // The peer hung up, or the transport failed under the connection.
          // The channels have had their `close` already.
          this.#core?.free();
          this.#core = null;
          this.#release();
          this.#iceConnectionState = 'closed';
          this.#setConnectionState('closed');
          break;
      }
    }

    #iceStateChanged(state: (CoreEvent & { type: 'icestate' })['state']): void {
      clearTimeout(this.#failTimer);
      this.#failTimer = undefined;
      if (state === 'new') return;
      if (state === 'disconnected') {
        if (!this.#everConnected) {
          // Every pair has been tried and none answered, unless a candidate
          // still to come makes another.
          this.#failTimer = setTimeout(() => {
            this.#setIceConnectionState('failed');
            this.#setConnectionState('failed');
          }, UNCONNECTED_FAILS_MS);
          return;
        }
        this.#setIceConnectionState('disconnected');
        this.#setConnectionState('disconnected');
        this.#failTimer = setTimeout(() => {
          this.#setIceConnectionState('failed');
          this.#setConnectionState('failed');
        }, DISCONNECTED_FAILS_MS);
        return;
      }
      this.#setIceConnectionState(state);
      // ICE alone is not a connection: `connected` waits for DTLS, which the
      // module reports on its own.
      this.#setConnectionState(
        this.#everConnected && state !== 'checking'
          ? 'connected'
          : 'connecting',
      );
    }

    #setConnectionState(state: RTCPeerConnectionState): void {
      if (this.#connectionState === state) return;
      this.#connectionState = state;
      this.dispatchEvent(new Event('connectionstatechange'));
    }

    #setIceConnectionState(state: RTCIceConnectionState): void {
      if (this.#iceConnectionState === state) return;
      this.#iceConnectionState = state;
      this.dispatchEvent(new Event('iceconnectionstatechange'));
    }

    #setIceGatheringState(state: RTCIceGatheringState): void {
      if (this.#iceGatheringState === state) return;
      this.#iceGatheringState = state;
      this.dispatchEvent(new Event('icegatheringstatechange'));
    }

    #transmit(
      number: number,
      address: string,
      port: number,
      datagram: Uint8Array,
    ): void {
      const socket = this.#sockets[number];
      // The socket queues what the system's send buffer has no room for. A
      // queue this long is a path that takes nothing, and to SCTP a datagram
      // dropped here is one the network lost.
      if (!socket || socket.udp.getSendQueueCount() >= SOCKET_BACKLOG) return;
      socket.udp.send(datagram, port, address);
    }

    #received(
      number: number,
      datagram: Uint8Array,
      port: number,
      address: string,
    ): void {
      if (
        this.#stunPending.size > 0 &&
        datagram.length >= 20 &&
        datagram[0] === 0x01 &&
        datagram[1] === 0x01 &&
        this.#reflexiveAnswer(datagram)
      ) {
        return;
      }
      if (!this.#core) return;
      if (this.#inbox.length - this.#inboxNext >= RECEIVE_BACKLOG) return;
      this.#inbox.push([number, datagram, port, address]);
      if (!this.#draining) {
        this.#draining = true;
        setImmediate(() => this.#drain());
      }
    }

    /** Give the module received datagrams for one slice of time. */
    #drain(): void {
      const until = performance.now() + RECEIVE_SLICE_MS;
      while (this.#inboxNext < this.#inbox.length && this.#core) {
        const [number, datagram, port, address] = this.#inbox[this.#inboxNext];
        this.#inboxNext += 1;
        try {
          this.#core.handleReceive(number, address, port, datagram);
        } catch {
          // An address the module cannot read is a datagram that is not ours.
        }
        if (performance.now() >= until) break;
      }
      if (this.#core && this.#inboxNext < this.#inbox.length) {
        // Not while the queue is long: dropping its head moves all the rest.
        if (this.#inboxNext >= 1024) {
          this.#inbox.splice(0, this.#inboxNext);
          this.#inboxNext = 0;
        }
        setImmediate(() => this.#drain());
      } else {
        this.#inbox = [];
        this.#inboxNext = 0;
        this.#draining = false;
      }
      // After the slice, so its events are delivered together and the timer
      // is armed once. A handler may close the connection.
      if (this.#core) this.#pump();
    }

    /** Bind a socket to one local address. Resolves null if it cannot be. */
    async #bind(local: LocalAddress): Promise<BoundSocket | null> {
      const udp = createSocket({
        type: local.family === 'IPv6' ? 'udp6' : 'udp4',
        ipv6Only: true,
      });
      let number = -1;
      udp.on('message', (datagram, remote) => {
        if (number >= 0) {
          this.#received(number, datagram, remote.port, remote.address);
        }
      });
      try {
        await new Promise<void>((resolve, reject) => {
          udp.once('error', reject);
          udp.bind({ address: local.address, port: 0, exclusive: true }, () => {
            udp.off('error', reject);
            resolve();
          });
        });
      } catch {
        // An address that went away between listing and binding.
        udp.close();
        return null;
      }
      // A datagram the system would not send is one the network lost.
      udp.on('error', () => {});
      if (!this.#core) {
        udp.close();
        return null;
      }
      for (const size of RECEIVE_BUFFER_BYTES) {
        try {
          udp.setRecvBufferSize(size);
          break;
        } catch {
          // Over this system's limit; the next size down.
        }
      }
      const socket: BoundSocket = {
        udp,
        local,
        port: udp.address().port,
        reflexive: false,
      };
      number = this.#sockets.length;
      this.#sockets.push(socket);
      return socket;
    }

    #emitCandidate(candidate: string | undefined): void {
      if (candidate === undefined) return;
      const mid = /^a=mid:(\S+)/m.exec(this.#offer ?? this.#answer ?? '')?.[1];
      this.dispatchEvent(
        Object.assign(new Event('icecandidate'), {
          candidate: {
            candidate,
            sdpMid: mid ?? null,
            sdpMLineIndex: 0,
          },
        }),
      );
    }

    /**
     * Gather this side's candidates: a host candidate for every local
     * address, then a server reflexive one for each IPv4 socket a STUN
     * server answers. Runs once, started by the local description.
     */
    async #gather(): Promise<void> {
      if (this.#gathering || !this.#core) return;
      this.#gathering = true;
      this.#setIceGatheringState('gathering');

      const bound = await Promise.all(
        hostAddresses(networkInterfaces()).map((local) => this.#bind(local)),
      );
      if (!this.#core) return;
      for (const [number, socket] of this.#sockets.entries()) {
        if (!bound.includes(socket)) continue;
        try {
          this.#emitCandidate(
            this.#call((core) =>
              core.addSocket(number, socketAddress(socket.local, socket.port)),
            ),
          );
        } catch {
          // An address the module will not offer. The others still are.
        }
      }

      // IPv6 needs no reflexive candidate: its host address is the one the
      // peer sees.
      const asking = this.#sockets.filter(
        (socket) => socket.local.family === 'IPv4',
      );
      if (asking.length === 0 || this.#servers.length === 0) {
        this.#gathered();
        return;
      }
      this.#stunTimers.push(
        setTimeout(() => this.#gathered(), STUN_TIMEOUT_MS),
      );
      // Each server is asked as soon as its own name resolves, so one that
      // is slow to resolve holds up none of the others.
      await Promise.all(
        this.#servers.map(async (server) => {
          let address: string;
          try {
            ({ address } = await lookup(server.host, { family: 4 }));
          } catch {
            return;
          }
          if (!this.#core || this.#iceGatheringState !== 'gathering') return;
          for (const [number, socket] of this.#sockets.entries()) {
            if (socket.local.family !== 'IPv4') continue;
            const id = crypto.getRandomValues(
              new Uint8Array(TRANSACTION_ID_LENGTH),
            );
            const request = bindingRequest(id);
            this.#stunPending.set(transactionKey(id), number);
            const send = () => {
              if (
                !socket.reflexive &&
                this.#iceGatheringState === 'gathering'
              ) {
                // With no route from this address the send fails, and the
                // socket gets no reflexive candidate.
                socket.udp.send(request, server.port, address);
              }
            };
            send();
            for (const delay of STUN_RESEND_MS) {
              this.#stunTimers.push(setTimeout(send, delay));
            }
          }
        }),
      );
      // No name resolved, so nothing was asked.
      if (this.#stunPending.size === 0) this.#gathered();
    }

    /** Take a datagram as the answer to one of this side's Binding requests. */
    #reflexiveAnswer(datagram: Uint8Array): boolean {
      const answer = readBindingResponse(datagram);
      if (!answer) return false;
      const number = this.#stunPending.get(answer.transactionId);
      if (number === undefined) return false;
      this.#stunPending.delete(answer.transactionId);
      const socket = this.#sockets[number];
      if (socket.reflexive || !this.#core) return true;
      let candidate: string | undefined;
      try {
        candidate = this.#call((core) =>
          core.addReflexiveAddress(
            number,
            socketAddress(
              { address: answer.address, family: 'IPv4' },
              answer.port,
            ),
          ),
        );
      } catch {
        // A server may answer with an address the module will not offer.
        // Another server's answer still can be, and one whose name is still
        // resolving has not been asked yet, so the gathering timeout is
        // what ends the wait.
        return true;
      }
      socket.reflexive = true;
      this.#emitCandidate(candidate);
      const waiting = this.#sockets.some(
        (other) => other.local.family === 'IPv4' && !other.reflexive,
      );
      if (!waiting) {
        this.#gathered();
      } else {
        this.#stunTimers.push(
          setTimeout(() => this.#gathered(), STUN_STRAGGLER_MS),
        );
      }
      return true;
    }

    /** Gathering is over: no candidate follows the null one. */
    #gathered(): void {
      this.#stopGathering();
      if (!this.#core || this.#iceGatheringState !== 'gathering') return;
      this.#setIceGatheringState('complete');
      this.dispatchEvent(
        Object.assign(new Event('icecandidate'), { candidate: null }),
      );
    }

    #stopGathering(): void {
      for (const timer of this.#stunTimers) clearTimeout(timer);
      this.#stunTimers = [];
      this.#stunPending.clear();
    }

    /** Let go of the module, the sockets and every timer. */
    #release(): void {
      this.#core?.free();
      this.#core = null;
      clearTimeout(this.#timer);
      this.#timer = undefined;
      clearTimeout(this.#failTimer);
      this.#failTimer = undefined;
      this.#stopGathering();
      this.#inbox = [];
      this.#inboxNext = 0;
      // On a later turn: a socket sends what it was handed on the next tick,
      // and the datagrams that tell the peer this side is closing are among
      // them.
      const sockets = this.#sockets.map((socket) => socket.udp);
      setImmediate(() => {
        for (const udp of sockets) udp.close();
      });
    }
  }

  return PeerConnection;
}
