/**
 * Two processes, one data channel, through the shared code the CLI runs
 * (`WebRTCConnection`, `createDataChannelDuplex`): the offerer sends
 * `MIB` MiB in the transfer's chunk size, the answerer checks and times it.
 * Either side may be str0m or node-datachannel ("ndc"), so this is the
 * interop check and the speed comparison at once.
 *
 *   bun prototypes/str0m-rtc/bench.ts str0m ndc [MiB]
 *
 * Signaling goes through the parent over IPC; ICE is host candidates only,
 * unless STUN=1.
 */
import { loadRtcPeerConnection } from '../../cli/webrtc';
import { ENCRYPTED_CHUNK_OVERHEAD, ENCRYPTION_CHUNK_SIZE } from '@/lib/crypto';
import type { DuplexChannel } from '@/lib/duplex-channel';
import { getStunUrls } from '@/lib/stun';
import { type PeerConnectionClass, WebRTCConnection, type WebRTCSignal } from '@/lib/webrtc';
import { loadStr0mPeerConnection } from './rtc';

type Impl = 'str0m' | 'ndc';
type Msg =
  | { t: 'signal'; signal: WebRTCSignal }
  | { t: 'result'; text: string; ok: boolean };

const CHUNK = ENCRYPTION_CHUNK_SIZE + ENCRYPTED_CHUNK_OVERHEAD;

async function peerClass(impl: Impl): Promise<PeerConnectionClass> {
  if (impl === 'str0m') {
    return (await loadStr0mPeerConnection()) as unknown as PeerConnectionClass;
  }
  return await loadRtcPeerConnection();
}

function fill(chunk: Uint8Array, index: number) {
  const seed = (index * 31) & 255;
  for (let j = 0; j < chunk.length; j++) chunk[j] = (seed + j) & 255;
}

/** Spot-checks a received chunk against `fill`. */
function looksRight(chunk: Uint8Array, index: number): boolean {
  const seed = (index * 31) & 255;
  for (const j of [0, 1, chunk.length >> 1, chunk.length - 1]) {
    if (chunk[j] !== ((seed + j) & 255)) return false;
  }
  return true;
}

async function child(role: 'offer' | 'answer', impl: Impl, mib: number) {
  // The shared code logs every step; keep the output to the result.
  if (!process.env.VERBOSE) console.log = () => {};
  const send = (msg: Msg) => process.send?.(msg);
  const result = (text: string, ok = true) => {
    send({ t: 'result', text, ok });
    setTimeout(() => process.exit(ok ? 0 : 1), 300);
  };
  const PeerConnection = await peerClass(impl);
  const config: RTCConfiguration = {
    iceServers: process.env.STUN ? getStunUrls().map((urls) => ({ urls })) : [],
  };
  const totalChunks = Math.ceil((mib * 1024 * 1024) / CHUNK);

  const onOpen = (channel: DuplexChannel) => {
    if (role === 'offer') void sender(channel);
    else receiver(channel);
  };

  const sender = async (channel: DuplexChannel) => {
    const chunk = new Uint8Array(CHUNK);
    const t0 = performance.now();
    let acked = false;
    let flushed = 0;
    const report = () => {
      if (acked && flushed) {
        result(`sender ${impl}: flushed in ${flushed.toFixed(2)} s`);
      }
    };
    // Before the first send: the ack can beat flush() home.
    channel.subscribe((m) => {
      if (m !== 'ack') return;
      acked = true;
      report();
    });
    for (let i = 0; i < totalChunks; i++) {
      fill(chunk, i);
      await channel.sendBinary(chunk);
    }
    await channel.sendText('done');
    await channel.flush();
    flushed = (performance.now() - t0) / 1000;
    report();
  };

  const receiver = (channel: DuplexChannel) => {
    let index = 0;
    let bytes = 0;
    let t0 = 0;
    channel.subscribe((m) => {
      if (typeof m === 'string') {
        if (m !== 'done') return;
        const s = (performance.now() - t0) / 1000;
        const ok = index === totalChunks;
        void channel.sendText('ack');
        result(
          `receiver ${impl}: ${index}/${totalChunks} chunks, ${(bytes / 1048576).toFixed(0)} MiB in ${s.toFixed(2)} s = ${(bytes / 1048576 / s).toFixed(1)} MiB/s`,
          ok,
        );
        return;
      }
      if (index === 0) t0 = performance.now();
      const chunk = new Uint8Array(m);
      if (chunk.length !== CHUNK || !looksRight(chunk, index)) {
        result(`receiver ${impl}: chunk ${index} is wrong (${chunk.length} bytes)`, false);
      }
      index++;
      bytes += chunk.length;
    });
  };

  const rtc = new WebRTCConnection(
    PeerConnection,
    config,
    (signal) => send({ t: 'signal', signal }),
    onOpen,
    (state) => {
      if (state === 'failed') result(`${role} ${impl}: connection failed`, false);
    },
  );
  process.on('message', (msg: Msg) => {
    if (msg.t === 'signal') {
      rtc.handleSignal(msg.signal).catch((e) => result(`${role} ${impl}: ${e}`, false));
    }
  });
  if (role === 'offer') {
    rtc.createDataChannel('bench');
    await rtc.createOffer();
  }
}

async function parent(offerImpl: Impl, answerImpl: Impl, mib: number) {
  const spawn = (role: string, impl: Impl) =>
    Bun.spawn(['bun', ...(process.env.PROF ? ['--cpu-prof-md', `--cpu-prof-dir=${process.env.PROF}`, `--cpu-prof-name=${role}-${impl}.md`] : []), import.meta.path, 'child', role, impl, String(mib)], {
      stdio: ['ignore', 'inherit', 'inherit'],
      ipc: (msg: Msg) => onMessage(role, msg),
    });
  const results: Msg[] = [];
  let finish: () => void = () => {};
  const finished = new Promise<void>((r) => {
    finish = r;
  });
  const onMessage = (role: string, msg: Msg) => {
    if (msg.t === 'signal') {
      (role === 'offer' ? answer : offer).send(msg);
    } else {
      results.push(msg);
      console.log(`  ${msg.ok ? 'ok  ' : 'FAIL'} ${msg.text}`);
      if (results.length === 2 || !msg.ok) finish();
    }
  };
  console.log(`${offerImpl} -> ${answerImpl}, ${mib} MiB`);
  const answer = spawn('answer', answerImpl);
  const offer = spawn('offer', offerImpl);
  const timeout = setTimeout(() => {
    console.log('  FAIL timed out');
    finish();
  }, Number(process.env.TIMEOUT_MS ?? 120_000));
  await finished;
  clearTimeout(timeout);
  // Let them exit on their own (a profile is written on exit).
  await Promise.race([Promise.all([offer.exited, answer.exited]), Bun.sleep(5000)]);
  offer.kill();
  answer.kill();
  process.exitCode = results.length === 2 && results.every((r) => r.t === 'result' && r.ok) ? 0 : 1;
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'child') {
  await child(rest[0] as 'offer' | 'answer', rest[1] as Impl, Number(rest[2]));
} else {
  await parent(mode as Impl, rest[0] as Impl, Number(rest[1] ?? 256));
}
