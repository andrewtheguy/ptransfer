import { readFile } from 'node:fs/promises';
import str0mBinary from '@andrewtheguy/str0m-wasm/str0m_wasm_bg.wasm' with {
  type: 'file',
};
import type { PeerConnectionClass } from '@/lib/webrtc';
import { peerConnectionClass } from './peer-connection';

/**
 * The `RTCPeerConnection` Bun does not have: str0m, compiled to WebAssembly
 * (`@andrewtheguy/str0m-wasm`), under the W3C interface in
 * `./peer-connection.ts`. Code Exchange and PIN Exchange connect over it, and
 * the Snowflake `webrtc` bridge reaches the Tor network over it, handed to
 * the Tor client as `rtcPeerConnection`. Either way it is passed to whoever
 * needs it, which is how the shared code and webtor take every
 * implementation, the tab's own included; nothing is installed as a global.
 *
 * Loaded only when one of those is chosen, since a command that uses neither
 * has no use for it. The binary is found the way the Tor client's is
 * (`cli/tor/webtor.ts`): the `type: 'file'` import is its path in
 * `node_modules` when run from source and inside the executable when
 * compiled, and `readFile` reads either.
 */

let classPromise: Promise<PeerConnectionClass> | undefined;

export function loadRtcPeerConnection(): Promise<PeerConnectionClass> {
  classPromise ??= (async () => {
    try {
      const module = await import('@andrewtheguy/str0m-wasm');
      await module.default({ module_or_path: await readFile(str0mBinary) });
      return peerConnectionClass(module.PeerConnection);
    } catch (error: unknown) {
      classPromise = undefined;
      throw error;
    }
  })();
  return classPromise;
}
