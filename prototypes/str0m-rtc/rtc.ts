/**
 * A W3C-shaped `RTCPeerConnection` for Bun over str0m compiled to WASI
 * (str0m_rtc.wasm, see build.ts) — a prototype replacement for
 * node-datachannel's polyfill.
 *
 * str0m is sans-IO, so this file is the IO: one UDP socket per local IPv4
 * address (the host candidates), STUN binding requests for the server
 * reflexive ones, a timer for str0m's timeouts, and the event plumbing the
 * shared code in src/lib listens to. Only the members that code uses are
 * here: one or more data channels, trickle or gathered SDP, no media, no
 * TURN.
 */
import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { WASI } from 'node:wasi';

const K_TIMEOUT = 1;
const K_TRANSMIT = 2;
const K_ICE = 3;
const K_CONNECTED = 4;
const K_OPEN = 5;
const K_DATA = 6;
const K_CLOSE = 7;
const K_LOW = 8;
const K_DEAD = 9;

/** How long STUN gets before gathering is called complete without it. */
const STUN_TIMEOUT_MS = 2000;
/** str0m's ICE never reports failure by itself; this does. */
const CONNECT_TIMEOUT_MS = 30_000;

interface Exports {
  memory: WebAssembly.Memory;
  in_buf(len: number): number;
  out_ptr(): number;
  out_len(): number;
  out_a(): number;
  out_b(): number;
  out_delay_ms(): number;
  addr_intern(len: number): number;
  addr_text(id: number): number;
  peer_new(): number;
  peer_free(p: number): void;
  peer_close(p: number): number;
  peer_add_local_candidate(p: number, kind: number, addr: number, base: number): number;
  peer_add_remote_candidate(p: number, len: number): number;
  peer_create_channel(p: number, len: number): number;
  peer_create_offer(p: number): number;
  peer_accept_offer(p: number, len: number): number;
  peer_accept_answer(p: number, len: number): number;
  peer_receive(p: number, src: number, dst: number, len: number): number;
  peer_tick(p: number): number;
  peer_poll(p: number): number;
  channel_send(p: number, h: number, binary: number, len: number): number;
  channel_buffered(p: number, h: number): number;
  channel_set_low(p: number, h: number, threshold: number): number;
  channel_close(p: number, h: number): number;
}

/** Datagram counters, printed at shutdown with STR0M_RTC_STATS=1. */
const stats = { in: 0, inBytes: 0, out: 0, outBytes: 0, backlogged: 0, refused: 0, ticks: 0 };
if (process.env.STR0M_RTC_STATS) {
  process.on('exit', () => console.error('str0m-rtc stats:', JSON.stringify(stats)));
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** The wasm module, its memory, and interned socket addresses. */
class Module {
  private addrIds = new Map<string, number>();
  private addrs: { host: string; port: number }[] = [];

  constructor(readonly ex: Exports) {}

  /** Copy bytes into the input buffer; returns their length. */
  input(bytes: Uint8Array): number {
    const ptr = this.ex.in_buf(bytes.length);
    new Uint8Array(this.ex.memory.buffer, ptr, bytes.length).set(bytes);
    return bytes.length;
  }

  inputText(text: string): number {
    return this.input(utf8.encode(text));
  }

  /** A view of the out buffer, valid until the next call into the module. */
  out(): Uint8Array {
    return new Uint8Array(this.ex.memory.buffer, this.ex.out_ptr(), this.ex.out_len());
  }

  outText(): string {
    return fromUtf8.decode(this.out());
  }

  /** A return code: negative is an error, with its message in the out buffer. */
  check(code: number, what: string): number {
    if (code === -1) throw new Error(`${what}: ${this.outText()}`);
    if (code < 0) throw new Error(`${what}: error ${code}`);
    return code;
  }

  intern(host: string, port: number): number {
    const key = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
    let id = this.addrIds.get(key);
    if (id === undefined) {
      id = this.check(this.ex.addr_intern(this.inputText(key)), 'address');
      this.addrIds.set(key, id);
      this.addrs[id] = { host, port };
    }
    return id;
  }

  /** Whether `addr(id)` can answer without a call into the module. */
  knows(id: number): boolean {
    return this.addrs[id] !== undefined;
  }

  /**
   * Host and port of an interned address, including ones str0m interned.
   * Resolving one not yet known overwrites the out buffer.
   */
  addr(id: number): { host: string; port: number } {
    let a = this.addrs[id];
    if (!a) {
      this.check(this.ex.addr_text(id), 'address');
      const text = this.outText();
      const colon = text.lastIndexOf(':');
      a = {
        host: text.slice(0, colon).replace(/^\[|\]$/g, ''),
        port: Number(text.slice(colon + 1)),
      };
      this.addrs[id] = a;
      this.addrIds.set(text, id);
    }
    return a;
  }
}

let modulePromise: Promise<Module> | null = null;

async function loadModule(wasmPath: string): Promise<Module> {
  const wasi = new WASI({ version: 'preview1', args: [], env: {} });
  const bytes = await Bun.file(wasmPath).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {
    wasi_snapshot_preview1: wasi.wasiImport,
  });
  // A reactor with no _initialize to run. Bun's node:wasi has no
  // initialize(); binding the memory is all the imports need.
  const ex = instance.exports as unknown as Exports & { _initialize?: () => void };
  (wasi as unknown as { setMemory(m: WebAssembly.Memory): void }).setMemory(ex.memory);
  ex._initialize?.();
  return new Module(ex);
}

// ------------------------------------------------------------------ STUN

const STUN_MAGIC = 0x2112a442;

function stunRequest(): { packet: Uint8Array; txid: string } {
  const packet = new Uint8Array(20);
  const view = new DataView(packet.buffer);
  view.setUint16(0, 0x0001); // Binding Request
  view.setUint16(2, 0);
  view.setUint32(4, STUN_MAGIC);
  crypto.getRandomValues(packet.subarray(8, 20));
  return { packet, txid: Buffer.from(packet.subarray(8, 20)).toString('hex') };
}

/**
 * Send a datagram; false means the socket is full and will drain. Bun throws
 * from the send after an ICMP unreachable (ECONNREFUSED, as when the remote
 * has exited): that datagram is lost, as a datagram may be, and str0m
 * retransmits or times out as for any other loss.
 */
function udpSend(socket: Socket, data: Uint8Array, port: number, host: string): boolean {
  try {
    return socket.udp.send(data, port, host);
  } catch {
    stats.refused++;
    return true;
  }
}

/** The mapped address of a Binding success response, if this is one. */
function stunMapped(
  buf: Uint8Array,
): { txid: string; host: string; port: number } | null {
  if (buf.length < 20) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint16(0) !== 0x0101 || view.getUint32(4) !== STUN_MAGIC) return null;
  const txid = Buffer.from(buf.subarray(8, 20)).toString('hex');
  const end = Math.min(buf.length, 20 + view.getUint16(2));
  for (let at = 20; at + 4 <= end; ) {
    const type = view.getUint16(at);
    const len = view.getUint16(at + 2);
    const value = at + 4;
    // A truncated attribute ends the message; an IPv4 address takes 8 bytes.
    if (value + len > end) break;
    if ((type === 0x0020 || type === 0x0001) && len >= 8 && view.getUint8(value + 1) === 0x01) {
      const xor = type === 0x0020;
      const port = view.getUint16(value + 2) ^ (xor ? STUN_MAGIC >>> 16 : 0);
      const ip = view.getUint32(value + 4) ^ (xor ? STUN_MAGIC : 0);
      const host = [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join('.');
      return { txid, host, port };
    }
    at = value + len + ((4 - (len % 4)) % 4);
  }
  return null;
}

function stunServers(config: RTCConfiguration): { host: string; port: number }[] {
  const out: { host: string; port: number }[] = [];
  for (const server of config.iceServers ?? []) {
    for (const url of [server.urls].flat()) {
      const m = /^stun:([^:?]+)(?::(\d+))?/.exec(url);
      if (m) out.push({ host: m[1], port: Number(m[2] ?? 3478) });
    }
  }
  return out;
}

function hostAddresses(): string[] {
  const forced = process.env.STR0M_RTC_HOSTS;
  if (forced) return forced.split(',');
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out.length > 0 ? out : ['127.0.0.1'];
}

// ---------------------------------------------------------------- events

/** EventTarget with the `on<type>` properties a W3C object has. */
class Target extends EventTarget {
  protected fire(event: Event) {
    const handler = (this as unknown as Record<string, unknown>)[`on${event.type}`];
    if (typeof handler === 'function') {
      try {
        handler.call(this, event);
      } catch (error) {
        console.error(`on${event.type} handler failed:`, error);
      }
    }
    this.dispatchEvent(event);
  }
}

function eventWith<T extends object>(type: string, fields: T): Event & T {
  return Object.assign(new Event(type), fields);
}

// ----------------------------------------------------------- data channel

export class Str0mDataChannel extends Target {
  binaryType: BinaryType = 'arraybuffer';
  readyState: RTCDataChannelState = 'connecting';
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onclose: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onbufferedamountlow: ((ev: Event) => unknown) | null = null;
  onclosing: ((ev: Event) => unknown) | null = null;

  private threshold = 0;
  /** Messages str0m had no room for yet, in order. */
  private queue: { bytes: Uint8Array; binary: number }[] = [];
  private queuedBytes = 0;
  /**
   * What was still unsent — in str0m's buffer or queued here — when the
   * channel started closing. `bufferedAmount` keeps it from then on, as a
   * browser's does past a close, and data-channel.ts's flush() relies on
   * that to tell bytes that left from bytes the close dropped. It is read
   * before str0m is told, since str0m drops a closing stream's buffer. A
   * close the remote starts reads 0: str0m has reset the stream by then, so
   * flush() resolves even if the remote closed before taking everything.
   * Left so on purpose: str0m counts a byte until it is SACKed, and a str0m
   * remote sends its reset ahead of a delayed SACK (200 ms), so a count kept
   * through the reset would fail a transfer whose receiver hung up the moment
   * it had the file — ptransfer's normal ending.
   */
  private unsentAtClose = 0;

  constructor(
    private pc: Str0mPeerConnection,
    readonly handle: number,
    readonly label: string,
  ) {
    super();
  }

  readonly ordered = true;
  readonly protocol = '';
  readonly negotiated = false;
  readonly maxPacketLifeTime = null;
  readonly maxRetransmits = null;
  get id() {
    return this.handle;
  }

  get bufferedAmount(): number {
    if (this.readyState === 'closing' || this.readyState === 'closed') {
      return this.unsentAtClose;
    }
    return this.pc.mod.ex.channel_buffered(this.pc.peer, this.handle) + this.queuedBytes;
  }

  get bufferedAmountLowThreshold() {
    return this.threshold;
  }

  set bufferedAmountLowThreshold(value: number) {
    this.threshold = value;
    if (this.readyState === 'open') {
      this.pc.mod.ex.channel_set_low(this.pc.peer, this.handle, value);
    }
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    if (this.readyState !== 'open') {
      throw new DOMException('Data channel is not open', 'InvalidStateError');
    }
    let bytes: Uint8Array;
    let binary = 1;
    if (typeof data === 'string') {
      bytes = utf8.encode(data);
      binary = 0;
    } else if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      throw new TypeError('Blob is not supported');
    }
    if (this.queue.length === 0 && this.write(bytes, binary)) return;
    // Copied: the caller may reuse its buffer once send returns.
    this.queue.push({ bytes: bytes.slice(), binary });
    this.queuedBytes += bytes.length;
  }

  private write(bytes: Uint8Array, binary: number): boolean {
    const { mod, peer } = this.pc;
    const code = mod.ex.channel_send(peer, this.handle, binary, mod.input(bytes));
    if (code < 0) mod.check(code, 'send');
    if (code === 1) this.pc.schedulePump();
    return code === 1;
  }

  /** Move queued messages into str0m as it makes room. */
  flush() {
    while (this.queue.length > 0 && this.readyState === 'open') {
      const next = this.queue[0];
      if (!this.write(next.bytes, next.binary)) return;
      this.queue.shift();
      this.queuedBytes -= next.bytes.length;
    }
  }

  close(): void {
    if (this.readyState === 'closed' || this.readyState === 'closing') return;
    this.unsentAtClose = this.bufferedAmount;
    this.readyState = 'closing';
    this.pc.mod.ex.channel_close(this.pc.peer, this.handle);
    this.pc.schedulePump();
  }

  /** @internal */
  opened() {
    // An ondatachannel handler may have closed it, or the connection, first.
    if (this.readyState !== 'connecting') return;
    this.readyState = 'open';
    if (this.threshold > 0) {
      this.pc.mod.ex.channel_set_low(this.pc.peer, this.handle, this.threshold);
    }
    this.fire(new Event('open'));
  }

  /** @internal */
  received(bytes: Uint8Array, binary: boolean) {
    let data: string | ArrayBuffer;
    if (!binary) data = fromUtf8.decode(bytes);
    else data = bytes.slice().buffer;
    this.fire(new MessageEvent('message', { data }));
  }

  /** @internal */
  closed() {
    if (this.readyState === 'closed') return;
    // Unless close() took it already. Read while the peer is still
    // allocated: shutdown closes its channels before it frees the peer.
    if (this.readyState !== 'closing') this.unsentAtClose = this.bufferedAmount;
    this.readyState = 'closed';
    this.queue = [];
    this.queuedBytes = 0;
    this.fire(new Event('close'));
  }

  /** @internal */
  low() {
    this.flush();
    if (this.queuedBytes === 0) this.fire(new Event('bufferedamountlow'));
  }
}

// -------------------------------------------------------- peer connection

interface Socket {
  udp: Bun.udp.Socket<'uint8array'>;
  id: number;
  /** Datagrams the kernel had no room for, sent on drain. */
  backlog: { data: Uint8Array; port: number; host: string }[];
}

export class Str0mPeerConnection extends Target {
  readonly peer: number;
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  iceGatheringState: RTCIceGatheringState = 'new';
  signalingState: RTCSignalingState = 'stable';

  onicecandidate: ((ev: Event) => unknown) | null = null;
  onconnectionstatechange: ((ev: Event) => unknown) | null = null;
  oniceconnectionstatechange: ((ev: Event) => unknown) | null = null;
  onicegatheringstatechange: ((ev: Event) => unknown) | null = null;
  ondatachannel: ((ev: Event) => unknown) | null = null;
  onsignalingstatechange: ((ev: Event) => unknown) | null = null;

  private sockets = new Map<number, Socket>();
  private ready: Promise<void>;
  private channels = new Map<number, Str0mDataChannel>();
  private candidates: string[] = [];
  private local: RTCSessionDescriptionInit | null = null;
  private remote: RTCSessionDescriptionInit | null = null;
  private answer: string | null = null;
  private stun = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private pumping = false;
  private again = false;
  private pumpQueued = false;
  private closing = false;
  /**
   * Set once shutdown starts. The module frees the peer then and hands its
   * slot to the next peer made, so after it nothing may call in with
   * `this.peer`: every async path checks this first.
   */
  private disposed = false;

  constructor(
    readonly mod: Module,
    config: RTCConfiguration = {},
  ) {
    super();
    this.peer = mod.ex.peer_new();
    this.ready = this.bind();
    this.ready.then(() => this.gatherStun(config)).catch((error) => {
      console.error('str0m-rtc: gathering failed:', error);
    });
  }

  // ------------------------------------------------------------ gathering

  private async bind() {
    for (const host of hostAddresses()) {
      const udp = await Bun.udpSocket({
        hostname: host,
        port: 0,
        binaryType: 'uint8array',
        socket: {
          data: (_s, buf, port, addr) => this.onDatagram(socket, buf, port, addr),
          drain: () => this.drain(socket),
          // ICMP unreachable from a peer that went away, and the like: UDP
          // has no connection to lose, and ICE decides what is reachable.
          error: () => {},
        },
      });
      if (this.disposed) {
        udp.close();
        return;
      }
      const socket: Socket = { udp, id: this.mod.intern(host, udp.port), backlog: [] };
      this.sockets.set(socket.id, socket);
      this.addLocalCandidate(0, socket.id, socket.id);
    }
  }

  private async gatherStun(config: RTCConfiguration) {
    const servers = stunServers(config);
    const pending: Promise<void>[] = [];
    for (const server of servers) {
      let ip: string;
      try {
        ip = (await lookup(server.host, { family: 4 })).address;
        if (this.disposed) return;
      } catch {
        continue;
      }
      for (const socket of this.sockets.values()) {
        const { packet, txid } = stunRequest();
        pending.push(
          new Promise<void>((resolve) => {
            this.stun.set(txid, socket.id);
            const done = () => resolve();
            this.stunWaiters.set(txid, done);
            setTimeout(done, STUN_TIMEOUT_MS);
          }),
        );
        udpSend(socket, packet, server.port, ip);
      }
    }
    if (this.iceGatheringState === 'new') this.setGathering('gathering');
    await Promise.all(pending);
    this.stun.clear();
    this.stunWaiters.clear();
    if (this.disposed) return;
    this.setGathering('complete');
    if (this.local) this.fire(eventWith('icecandidate', { candidate: null }));
  }

  private stunWaiters = new Map<string, () => void>();

  private setGathering(state: RTCIceGatheringState) {
    if (this.iceGatheringState === state) return;
    this.iceGatheringState = state;
    this.fire(new Event('icegatheringstatechange'));
  }

  private addLocalCandidate(kind: number, addr: number, base: number) {
    if (this.disposed) return;
    const code = this.mod.ex.peer_add_local_candidate(this.peer, kind, addr, base);
    if (code !== 0) return; // redundant, or refused
    const text = this.mod.outText();
    this.candidates.push(text);
    if (this.local) this.announce(text);
    this.schedulePump();
  }

  private announce(text: string) {
    const mid = /a=mid:(\S+)/.exec(this.local?.sdp ?? '')?.[1] ?? '0';
    const candidate = {
      candidate: text,
      sdpMid: mid,
      sdpMLineIndex: 0,
      usernameFragment: null,
      toJSON() {
        return { candidate: text, sdpMid: mid, sdpMLineIndex: 0 };
      },
    };
    this.fire(eventWith('icecandidate', { candidate }));
  }

  // ------------------------------------------------------------------ IO

  private onDatagram(socket: Socket, buf: Uint8Array, port: number, host: string) {
    if (this.disposed) return;
    if (this.stun.size > 0) {
      const mapped = stunMapped(buf);
      if (mapped && this.stun.get(mapped.txid) === socket.id) {
        this.stun.delete(mapped.txid);
        const addr = this.mod.intern(mapped.host, mapped.port);
        this.addLocalCandidate(1, addr, socket.id);
        this.stunWaiters.get(mapped.txid)?.();
        return;
      }
    }
    stats.in++;
    stats.inBytes += buf.length;
    const src = this.mod.intern(host, port);
    const code = this.mod.ex.peer_receive(this.peer, src, socket.id, this.mod.input(buf));
    if (code === -1) console.warn('str0m-rtc: input refused:', this.mod.outText());
    this.pump();
  }

  private transmit(srcId: number, dstId: number, data: Uint8Array) {
    const socket = this.sockets.get(srcId);
    if (!socket) return;
    // `data` is a view of the module's out buffer, which resolving a new
    // address overwrites with its text: keep a copy first.
    if (!this.mod.knows(dstId)) data = data.slice();
    const { host, port } = this.mod.addr(dstId);
    stats.out++;
    stats.outBytes += data.length;
    if (socket.backlog.length > 0 || !udpSend(socket, data, port, host)) {
      stats.backlogged++;
      socket.backlog.push({ data: data.slice(), port, host });
    }
  }

  private drain(socket: Socket) {
    while (socket.backlog.length > 0) {
      const next = socket.backlog[0];
      if (!udpSend(socket, next.data, next.port, next.host)) return;
      socket.backlog.shift();
    }
  }

  /** Pump once the current task is done, coalescing sends. */
  schedulePump() {
    if (this.pumpQueued) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      this.pump();
    });
  }

  /** Drain str0m's output until it asks for a timeout. */
  pump() {
    if (this.disposed) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        this.pumpOnce();
      } while (this.again);
    } finally {
      this.pumping = false;
    }
  }

  private pumpOnce() {
    const { ex } = this.mod;
    for (let spins = 0; ; spins++) {
      // An event handler below may have closed the connection.
      if (this.disposed) return;
      const kind = ex.peer_poll(this.peer);
      switch (kind) {
        case K_TIMEOUT: {
          const delay = ex.out_delay_ms();
          if (delay <= 0 && spins < 1000) {
            ex.peer_tick(this.peer);
            continue;
          }
          // str0m's buffer is shared by every channel, so room another
          // channel's acks made may be the room a queued one waits for; its
          // own low event never comes if it has nothing in flight.
          for (const channel of this.channels.values()) channel.flush();
          if (this.timer) clearTimeout(this.timer);
          this.timer = setTimeout(() => {
            this.timer = null;
            if (this.disposed) return;
            stats.ticks++;
            ex.peer_tick(this.peer);
            this.pump();
          }, Math.max(0, Math.ceil(delay)));
          return;
        }
        case K_TRANSMIT:
          this.transmit(ex.out_a(), ex.out_b(), this.mod.out());
          break;
        case K_ICE:
          this.onIce(ex.out_a());
          break;
        case K_CONNECTED:
          this.clearConnectTimer();
          this.setConnection('connected');
          break;
        case K_OPEN: {
          const handle = ex.out_a();
          const remote = ex.out_b() === 1;
          const label = this.mod.outText();
          let channel = this.channels.get(handle);
          if (!channel) {
            channel = new Str0mDataChannel(this, handle, label);
            this.channels.set(handle, channel);
          }
          if (remote) this.fire(eventWith('datachannel', { channel }));
          channel.opened();
          break;
        }
        case K_DATA:
          this.channels.get(ex.out_a())?.received(this.mod.out(), ex.out_b() === 1);
          break;
        case K_CLOSE: {
          const handle = ex.out_a();
          this.channels.get(handle)?.closed();
          this.channels.delete(handle);
          break;
        }
        case K_LOW:
          this.channels.get(ex.out_a())?.low();
          break;
        case K_DEAD:
          this.shutdown(this.closing ? 'closed' : 'failed');
          return;
        default:
          console.warn('str0m-rtc: poll failed:', this.mod.outText());
          return;
      }
    }
  }

  private onIce(code: number) {
    const states: RTCIceConnectionState[] = [
      'new',
      'checking',
      'connected',
      'completed',
      'disconnected',
    ];
    const state = states[code] ?? 'new';
    if (state === this.iceConnectionState) return;
    this.iceConnectionState = state;
    this.fire(new Event('iceconnectionstatechange'));
    if (state === 'checking' && this.connectionState === 'new') {
      this.setConnection('connecting');
    } else if (state === 'disconnected' && this.connectionState === 'connected') {
      this.setConnection('disconnected');
    } else if (
      (state === 'connected' || state === 'completed') &&
      this.connectionState === 'disconnected'
    ) {
      this.setConnection('connected');
    }
  }

  private setConnection(state: RTCPeerConnectionState) {
    if (this.connectionState === state) return;
    this.connectionState = state;
    this.fire(new Event('connectionstatechange'));
  }

  private clearConnectTimer() {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private startConnectTimer() {
    if (this.connectTimer || this.connectionState === 'connected') return;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.connectionState !== 'connected') this.shutdown('failed');
    }, CONNECT_TIMEOUT_MS);
  }

  // ---------------------------------------------------------- signaling

  get localDescription(): RTCSessionDescriptionInit | null {
    if (!this.local) return null;
    let sdp = this.local.sdp ?? '';
    for (const c of this.candidates) {
      const line = `a=${c}`;
      if (!sdp.includes(line)) sdp += `${line}\r\n`;
    }
    if (this.iceGatheringState === 'complete' && !sdp.includes('a=end-of-candidates')) {
      sdp += 'a=end-of-candidates\r\n';
    }
    return { type: this.local.type, sdp };
  }

  get remoteDescription(): RTCSessionDescriptionInit | null {
    return this.remote;
  }

  get currentLocalDescription() {
    return this.localDescription;
  }

  get currentRemoteDescription() {
    return this.remoteDescription;
  }

  /** Refuse a call on a connection that is closed or has failed. */
  private live() {
    if (this.disposed) {
      throw new DOMException('The connection is closed', 'InvalidStateError');
    }
  }

  createDataChannel(label: string, _init?: RTCDataChannelInit): Str0mDataChannel {
    this.live();
    const handle = this.mod.check(
      this.mod.ex.peer_create_channel(this.peer, this.mod.inputText(label)),
      'createDataChannel',
    );
    const channel = new Str0mDataChannel(this, handle, label);
    this.channels.set(handle, channel);
    this.schedulePump();
    return channel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    await this.ready;
    this.live();
    this.mod.check(this.mod.ex.peer_create_offer(this.peer), 'createOffer');
    return { type: 'offer', sdp: this.mod.outText() };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    if (!this.answer) throw new DOMException('No remote offer', 'InvalidStateError');
    return { type: 'answer', sdp: this.answer };
  }

  async setLocalDescription(desc?: RTCSessionDescriptionInit): Promise<void> {
    this.live();
    if (!desc) throw new TypeError('setLocalDescription needs a description');
    this.local = desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
    this.fire(new Event('signalingstatechange'));
    if (this.iceGatheringState === 'new') this.setGathering('gathering');
    // The candidates gathered so far are already in the SDP; trickle them
    // anyway, the way a browser does, then whatever STUN adds.
    for (const c of this.candidates) this.announce(c);
    if (this.iceGatheringState === 'complete') {
      this.fire(eventWith('icecandidate', { candidate: null }));
    }
    if (desc.type === 'answer') this.startConnectTimer();
    this.schedulePump();
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    await this.ready;
    this.live();
    const sdp = desc.sdp ?? '';
    if (desc.type === 'offer') {
      this.mod.check(
        this.mod.ex.peer_accept_offer(this.peer, this.mod.inputText(sdp)),
        'setRemoteDescription(offer)',
      );
      this.answer = this.mod.outText();
      this.signalingState = 'have-remote-offer';
    } else if (desc.type === 'answer') {
      this.mod.check(
        this.mod.ex.peer_accept_answer(this.peer, this.mod.inputText(sdp)),
        'setRemoteDescription(answer)',
      );
      this.signalingState = 'stable';
      this.startConnectTimer();
    } else {
      throw new TypeError(`Unsupported description type ${desc.type}`);
    }
    this.remote = { type: desc.type, sdp };
    this.fire(new Event('signalingstatechange'));
    this.pump();
  }

  async addIceCandidate(init?: RTCIceCandidateInit | null): Promise<void> {
    const text = init?.candidate;
    if (!text) return;
    this.live();
    this.mod.check(
      this.mod.ex.peer_add_remote_candidate(this.peer, this.mod.inputText(text)),
      'addIceCandidate',
    );
    this.pump();
  }

  close(): void {
    if (this.disposed) {
      // Failed earlier: the peer is already freed, and its slot may be
      // another connection's by now.
      this.setConnection('closed');
      return;
    }
    // disconnect() leaves str0m inert, with no more output, so close the
    // channels first and send their stream resets: the remote sees its
    // channels close at once. Only datagrams go out here, never events: a
    // handler could re-enter close(), and a pump already running (close()
    // called from a handler) would only defer the work until after the free.
    this.closing = true;
    for (const channel of this.channels.values()) channel.close();
    this.sendPending();
    this.mod.ex.peer_close(this.peer);
    this.shutdown('closed');
  }

  /** Send what str0m has to send, dropping its events. */
  private sendPending() {
    const { ex } = this.mod;
    for (let spins = 0; spins < 1000; spins++) {
      const kind = ex.peer_poll(this.peer);
      if (kind === K_TRANSMIT) this.transmit(ex.out_a(), ex.out_b(), this.mod.out());
      else if (kind === K_TIMEOUT || kind === K_DEAD || kind < 0) return;
    }
  }

  private shutdown(state: 'closed' | 'failed') {
    if (this.disposed) return;
    this.disposed = true;
    this.clearConnectTimer();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const channel of this.channels.values()) channel.closed();
    this.channels.clear();
    for (const socket of this.sockets.values()) {
      // Let a last datagram (a close) leave before the socket goes.
      setTimeout(() => socket.udp.close(), 100);
    }
    this.sockets.clear();
    this.mod.ex.peer_free(this.peer);
    if (state === 'failed') {
      this.iceConnectionState = 'failed';
      this.fire(new Event('iceconnectionstatechange'));
    }
    this.setConnection(state);
  }
}

/**
 * The `RTCPeerConnection` class over str0m, bound to one loaded module — the
 * shape `loadRtcPeerConnection()` in cli/webrtc.ts returns.
 */
export async function loadStr0mPeerConnection(
  wasmPath = path.join(import.meta.dir, 'str0m_rtc.wasm'),
) {
  modulePromise ??= loadModule(wasmPath);
  const mod = await modulePromise;
  return class extends Str0mPeerConnection {
    constructor(config?: RTCConfiguration) {
      super(mod, config);
    }
  };
}
