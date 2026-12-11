import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse, sep } from 'node:path';
import type { TestRendererSetup } from '@opentui/core/testing';
import { testRender } from '@opentui/react/test-utils';
import type { ReactNode } from 'react';
import { act } from 'react';
import {
  generateMutualClipboardData,
  generateMutualOfferBinary,
} from '@/lib/code-signaling';
import { generatePin } from '@/lib/crypto';
import { setLocale } from '@/lib/i18n';
import { ACCESS_CHECKS_BYPASSED, denyAccess } from '../testing/deny-access';
import { App } from './app';
import { MaskedField } from './masked-field';
import { Picker } from './picker';
import { type Accepted, ReceiveInputScreen } from './receive-input';
import { Run } from './run';
import { SendMode } from './send-mode';

/**
 * The terminal UI's screens, drawn and driven.
 *
 * OpenTUI loads a native Zig core over FFI and needs Bun or a very recent
 * Node, which the vitest unit project does not have, so these run under
 * `bun test` — `bun run test:tui` — and the vitest run leaves `*.tui.test.tsx`
 * alone. What they cover is the UI itself: what a screen draws, and what a
 * keystroke does to it. A transfer's own behaviour is tested through the line
 * interface, which is what the live tests drive.
 */

const ONION = 'zrmxlosp6cvmkhxwhx7267wkvqyztsrmloqw76eu4fhn2gsbg5zk4kad.onion';

/**
 * A Code Exchange code the size a real one is.
 *
 * It carries the SDP and every ICE candidate the sender gathered, so its
 * length follows the host it was made on and has no ceiling in the protocol.
 * The candidates here are distinct, as a real gather's are — a repeated one
 * deflates away and would make the code look far shorter than it is.
 */
function code(candidates: number, anonymous = false): string {
  const sdp = `v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:Nx2R\r\na=ice-pwd:gY0Xx3vBqLpZkE8sWtCfRmDn\r\na=fingerprint:sha-256 8D:4A:2F:9C:1B:6E:73:A0:55:CD:12:EF:34:90:7B:26:48:F1:AC:5D:9E:03:B8:61:2C:D7:4F:8A:15:60:E9:3B\r\na=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\n`;
  return generateMutualClipboardData(
    generateMutualOfferBinary(
      { type: 'offer', sdp },
      Array.from(
        { length: candidates },
        (_, i) =>
          `candidate:${i} 1 udp ${1677729535 - i * 7} ${10 + i}.${(i * 37) % 251}.${(i * 91) % 253}.${(i * 13) % 249} ${40000 + i * 137} typ srflx raddr 192.168.${i}.${i * 3} rport ${54000 + i} generation 0 ufrag N${i}x2R`,
      ),
      {
        createdAt: Date.now(),
        fileName: 'holiday-photos.zip',
        fileSize: 128 * 1024 * 1024,
        mimeType: 'application/zip',
        publicKey: crypto.getRandomValues(new Uint8Array(65)),
        salt: crypto.getRandomValues(new Uint8Array(16)),
        // An anonymous offer names no relays: its pool is a constant both
        // sides hold, and it is the one kind of code that starts Tor.
        ...(anonymous
          ? { anonymous: true }
          : {
              relays: [
                'wss://relay.damus.io',
                'wss://nos.lol',
                'wss://nostr.wine',
              ],
            }),
      },
    ),
  );
}

/** Long enough that a bare ESC has been given up on as an escape sequence. */
const ESCAPE_TIMEOUT_MS = 60;

const torn: (() => void)[] = [];

afterEach(() => {
  for (const down of torn.splice(0)) down();
});

interface Screen extends TestRendererSetup {
  /** Let React commit what the last keystroke changed, then draw it. */
  settle(): Promise<void>;
  /** The frame as characters, with its box drawing left in. */
  frame(): string;
}

async function draw(node: ReactNode): Promise<Screen> {
  const setup = await testRender(node, { width: 80, height: 24 });
  torn.push(() => setup.renderer.destroy());
  // `flush` draws what React has already committed, and a keystroke's state
  // change is committed on a later task; `act` is what runs that task and the
  // effects behind it, which is how `testRender` means to be driven. The wait
  // is long enough for the input parser's escape timeout: a lone ESC could
  // still be the start of an arrow key, so it is held until it is not.
  const settle = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ESCAPE_TIMEOUT_MS));
    });
    await setup.flush();
  };
  await settle();
  return { ...setup, settle, frame: setup.captureCharFrame };
}

/**
 * The frame's text with the box and the line breaks taken out, for a line the
 * screen wraps where a path is long — a temporary folder on Windows is.
 */
function unwrapped(frame: string): string {
  return frame.replace(/[│┌┐└┘─]/g, ' ').replace(/\s+/g, ' ');
}

/** A directory holding one folder and two files, for the picker to list. */
async function tree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ptransfer-tui-'));
  await mkdir(join(root, 'photos'));
  await writeFile(join(root, 'notes.txt'), 'hello');
  await writeFile(join(root, 'report.pdf'), 'x'.repeat(2048));
  return root;
}

describe('the path picker', () => {
  it('lists a folder before its files, each with a box to mark', async () => {
    const root = await tree();
    const screen = await draw(
      <Picker
        mode="paths"
        start={root}
        title="Send"
        onDone={() => {}}
        onCancel={() => {}}
      />,
    );
    const frame = screen.frame();
    expect(frame.indexOf(`photos${sep}`)).toBeLessThan(
      frame.indexOf('notes.txt'),
    );
    expect(frame).toContain(`[ ] photos${sep}`);
    expect(frame).toContain('2.0 KiB');
    expect(frame).toContain('Nothing marked yet');
  });

  it('marks what the cursor is on and hands the marked paths over', async () => {
    const root = await tree();
    const chosen: string[][] = [];
    const screen = await draw(
      <Picker
        mode="paths"
        start={root}
        title="Send"
        onDone={(paths) => chosen.push(paths)}
        onCancel={() => {}}
      />,
    );
    // Down twice: past `../` and `photos/`, onto `notes.txt`. Keys arriving
    // in one batch is the point — the cursor must not be read off the frame
    // they landed in.
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressKey(' ');
    await screen.settle();
    expect(screen.frame()).toContain('[x] notes.txt');
    expect(screen.frame()).toContain('1 marked');
    screen.mockInput.pressTab();
    await screen.settle();
    expect(chosen).toEqual([[join(root, 'notes.txt')]]);
  });

  it('walks into a folder and marks what is inside it', async () => {
    const root = await tree();
    await writeFile(join(root, 'photos', 'one.jpg'), 'jpg');
    const chosen: string[][] = [];
    const screen = await draw(
      <Picker
        mode="paths"
        start={root}
        title="Send"
        onDone={(paths) => chosen.push(paths)}
        onCancel={() => {}}
      />,
    );
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressArrow('right');
    await screen.settle();
    expect(screen.frame()).toContain('one.jpg');
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressKey(' ');
    await screen.settle();
    screen.mockInput.pressTab();
    await screen.settle();
    expect(chosen).toEqual([[join(root, 'photos', 'one.jpg')]]);
  });

  it('takes the folder it is browsing when it is picking one', async () => {
    const root = await tree();
    const chosen: string[][] = [];
    const screen = await draw(
      <Picker
        mode="folder"
        start={root}
        title="Receive"
        onDone={(paths) => chosen.push(paths)}
        onCancel={() => {}}
      />,
    );
    expect(screen.frame()).toContain('tab save here');
    screen.mockInput.pressTab();
    await screen.settle();
    expect(chosen).toEqual([[root]]);
  });

  it('climbs out on enter over `../` rather than taking the folder', async () => {
    const root = await tree();
    const chosen: string[][] = [];
    const screen = await draw(
      <Picker
        mode="folder"
        start={join(root, 'photos')}
        title="Receive"
        onDone={(paths) => chosen.push(paths)}
        onCancel={() => {}}
      />,
    );
    // The cursor opens on `../`, and Enter there means what it says.
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(chosen).toEqual([]);
    expect(screen.frame()).toContain('notes.txt');
    // Down onto `photos/`: Enter walks back into it, still taking nothing.
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(chosen).toEqual([]);
    screen.mockInput.pressTab();
    await screen.settle();
    expect(chosen).toEqual([[join(root, 'photos')]]);
  });

  it.skipIf(process.platform !== 'win32')(
    'climbs from a drive root to the drives on Windows, and opens one',
    async () => {
      const drive = parse(await tree()).root;
      const chosen: string[][] = [];
      const screen = await draw(
        <Picker
          mode="folder"
          start={drive}
          title="Receive"
          onDone={(paths) => chosen.push(paths)}
          onCancel={() => {}}
        />,
      );
      screen.mockInput.pressArrow('left');
      await screen.settle();
      expect(screen.frame()).toContain('Drives');
      expect(screen.frame()).toContain(drive);
      expect(screen.frame()).not.toContain(`..${sep}`);
      // There is no folder to save into among the drives.
      screen.mockInput.pressTab();
      await screen.settle();
      expect(chosen).toEqual([]);
      expect(screen.frame()).toContain('Open a drive');
      // The cursor opens on the first drive; walk to the one we came from.
      const letters = screen.frame().match(/[A-Z]:\\/g) ?? [];
      for (const letter of letters) {
        if (letter === drive) break;
        screen.mockInput.pressArrow('down');
      }
      screen.mockInput.pressEnter();
      await screen.settle();
      screen.mockInput.pressTab();
      await screen.settle();
      expect(chosen).toEqual([[drive]]);
    },
  );

  it('says which folder tab would save into', async () => {
    const root = await tree();
    const screen = await draw(
      <Picker
        mode="folder"
        start={root}
        title="Receive"
        onDone={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.frame()).toContain('tab to save here');
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressArrow('right');
    await screen.settle();
    expect(unwrapped(screen.frame())).toContain('photos · tab to save here');
  });

  it('hands over the path the check gave back, not the one browsed', async () => {
    const root = await tree();
    const chosen: string[][] = [];
    const screen = await draw(
      <Picker
        mode="folder"
        start={root}
        title="Receive"
        accept={async (directory) => `${directory}/checked`}
        onDone={(paths) => chosen.push(paths)}
        onCancel={() => {}}
      />,
    );
    screen.mockInput.pressTab();
    await screen.settle();
    expect(chosen).toEqual([[`${root}/checked`]]);
  });

  it('stays where it is and says why a folder was refused', async () => {
    const root = await tree();
    const chosen: string[][] = [];
    const screen = await draw(
      <Picker
        mode="folder"
        start={root}
        title="Receive"
        accept={(directory) =>
          Promise.reject(new Error(`Cannot save files in ${directory}`))
        }
        onDone={(paths) => chosen.push(paths)}
        onCancel={() => {}}
      />,
    );
    screen.mockInput.pressTab();
    await screen.settle();
    expect(screen.frame()).toContain('Cannot save files in');
    expect(chosen).toEqual([]);
    // The refusal is about the folder that was under Enter, so walking into
    // another one clears it.
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressArrow('right');
    await screen.settle();
    expect(screen.frame()).not.toContain('Cannot save files in');
  });
});

describe('the send mode screen', () => {
  it('offers the tab’s three modes and summarizes what was marked', async () => {
    const root = await tree();
    const screen = await draw(
      <SendMode
        paths={[join(root, 'notes.txt')]}
        onStart={() => {}}
        onCancel={() => {}}
      />,
    );
    const frame = screen.frame();
    expect(frame).toContain('notes.txt · 5 B');
    expect(frame).toContain('PIN Exchange');
    expect(frame).toContain('Code Exchange');
    expect(frame).toContain('Tor Onion Service');
  });

  it('opens on Code Exchange, as the tab does, and starts it', async () => {
    const root = await tree();
    const started: { mode: string; anonymous: boolean }[] = [];
    const screen = await draw(
      <SendMode
        paths={[join(root, 'notes.txt')]}
        onStart={(choice) =>
          started.push({ mode: choice.mode, anonymous: choice.anonymous })
        }
        onCancel={() => {}}
      />,
    );
    expect(screen.frame()).toContain('[ ] Anonymous signaling and relay');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(started).toEqual([{ mode: 'code', anonymous: false }]);
  });

  it('starts PIN Exchange one row below Code Exchange', async () => {
    const root = await tree();
    const started: { mode: string; anonymous: boolean }[] = [];
    const screen = await draw(
      <SendMode
        paths={[join(root, 'notes.txt')]}
        onStart={(choice) =>
          started.push({ mode: choice.mode, anonymous: choice.anonymous })
        }
        onCancel={() => {}}
      />,
    );
    screen.mockInput.pressArrow('down');
    await screen.settle();
    expect(screen.frame()).toContain('[ ] Anonymous signaling (experimental)');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(started).toEqual([{ mode: 'pin', anonymous: false }]);
  });

  it('starts Code Exchange with the anonymous fallback the a key turns on', async () => {
    const root = await tree();
    const started: { mode: string; anonymous: boolean }[] = [];
    const screen = await draw(
      <SendMode
        paths={[join(root, 'notes.txt')]}
        onStart={(choice) =>
          started.push({ mode: choice.mode, anonymous: choice.anonymous })
        }
        onCancel={() => {}}
      />,
    );
    screen.mockInput.pressKey('a');
    await screen.settle();
    expect(screen.frame()).toContain('[x] Anonymous signaling and relay');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(started).toEqual([{ mode: 'code', anonymous: true }]);
  });

  it('leaves the anonymous option off the Tor mode, which has none', async () => {
    const root = await tree();
    const started: { mode: string; anonymous: boolean }[] = [];
    const screen = await draw(
      <SendMode
        paths={[join(root, 'notes.txt')]}
        onStart={(choice) =>
          started.push({ mode: choice.mode, anonymous: choice.anonymous })
        }
        onCancel={() => {}}
      />,
    );
    // Turned on where it exists, then carried down to the row that has no
    // such option: the row is gone, and so is what it would have turned on.
    screen.mockInput.pressKey('a');
    await screen.settle();
    expect(screen.frame()).toContain('[x] Anonymous signaling');
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressArrow('down');
    await screen.settle();
    expect(screen.frame()).not.toContain('Anonymous signaling');
    // And the key does nothing here, rather than changing an unseen setting.
    screen.mockInput.pressKey('a');
    await screen.settle();
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(started).toEqual([{ mode: 'tor', anonymous: false }]);
  });

  it('starts on the setting the key changed, even in one batch with enter', async () => {
    const root = await tree();
    const started: { anonymous: boolean; bridge: string }[] = [];
    const screen = await draw(
      <SendMode
        paths={[join(root, 'notes.txt')]}
        onStart={(choice) =>
          started.push({ anonymous: choice.anonymous, bridge: choice.bridge })
        }
        onCancel={() => {}}
      />,
    );
    // No settle between them: both keys are handled before React has
    // committed anything the first one changed.
    screen.mockInput.pressKey('a');
    screen.mockInput.pressKey('b');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(started).toEqual([{ anonymous: true, bridge: 'webrtc' }]);
  });
});

describe('the masked field', () => {
  it('submits what was typed, even when enter lands in the same batch', async () => {
    const given: string[] = [];
    const screen = await draw(<MaskedField onSubmit={(v) => given.push(v)} />);
    screen.mockInput.pressKey('a');
    screen.mockInput.pressKey('b');
    screen.mockInput.pressKey('c');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(given).toEqual(['abc']);
  });

  it('submits a pasted password without a frame drawn in between', async () => {
    const given: string[] = [];
    const screen = await draw(<MaskedField onSubmit={(v) => given.push(v)} />);
    await screen.mockInput.pasteBracketedText('ABCD-EFGH-JKLM');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(given).toEqual(['ABCD-EFGH-JKLM']);
  });

  it('draws a dot per character and never the password', async () => {
    const screen = await draw(<MaskedField onSubmit={() => {}} />);
    await screen.mockInput.pasteBracketedText('secret');
    await screen.settle();
    expect(screen.frame()).toContain('••••••');
    expect(screen.frame()).not.toContain('secret');
  });
});

describe('the receive screen', () => {
  it('reads an onion address off what was pasted', async () => {
    const accepted: unknown[] = [];
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={(what) => accepted.push(what)}
        onCancel={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText(ONION);
    await screen.settle();
    expect(screen.frame()).toContain('A Tor onion service');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(accepted).toEqual([{ kind: 'onion', address: ONION }]);
  });

  it('reads a PIN off what was typed and takes it', async () => {
    const accepted: unknown[] = [];
    const pin = generatePin();
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={(what) => accepted.push(what)}
        onCancel={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText(pin);
    await screen.settle();
    expect(screen.frame()).toContain('A PIN Exchange PIN');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(accepted).toEqual([{ kind: 'pin', pin, anonymous: false }]);
  });

  it('says an anonymous PIN goes through Tor, and offers the bridge', async () => {
    const accepted: unknown[] = [];
    const pin = generatePin('anonymous');
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={(what) => accepted.push(what)}
        onCancel={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText(pin);
    await screen.settle();
    expect(screen.frame()).toContain('anonymous, so its handshake is over Tor');
    expect(screen.frame()).toContain('Tor bridge');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(accepted).toEqual([{ kind: 'pin', pin, anonymous: true }]);
  });

  it('refuses text that is none of the three', async () => {
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={() => {}}
        onCancel={() => {}}
      />,
    );
    // Enter in the same batch as the paste: the field has the text before any
    // frame has been drawn with it, and submitting must read that, not the
    // state left over from the frame before.
    await screen.mockInput.pasteBracketedText('good morning');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(screen.frame()).toContain('not a PIN, a code, or an onion address');
  });

  it('says where the file is saved is the screen after this one', async () => {
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.frame()).toContain('Where it is saved is the next screen');
  });

  it('takes a whole code, however far past a field’s own cap it runs', async () => {
    const taken: Accepted[] = [];
    const whole = code(16);
    // Past the thousand characters OpenTUI's own input stops at, which it
    // drops the rest of a paste for without saying anything.
    expect(whole.length).toBeGreaterThan(1000);
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={(what) => taken.push(what)}
        onCancel={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText(whole);
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(taken).toEqual([{ kind: 'offer', code: whole }]);
  });

  it('says a code arrived in part rather than calling it no code at all', async () => {
    const taken: Accepted[] = [];
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={(what) => taken.push(what)}
        onCancel={() => {}}
      />,
    );
    // The PT01 header survives a cut, so this is what a code looks like when
    // something along the way stopped carrying it.
    await screen.mockInput.pasteBracketedText(code(16).slice(0, 1000));
    await screen.settle();
    expect(screen.frame()).toContain('not a whole one');
    expect(screen.frame()).not.toContain('A Code Exchange code');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(taken).toEqual([]);
  });

  it('names the Tor bridge and turns it over on tab, for an onion', async () => {
    const bridges: string[] = [];
    const screen = await draw(
      <ReceiveInputScreen
        bridge="webrtc"
        onBridge={() => bridges.push('turned')}
        onAccept={() => {}}
        onCancel={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText(ONION);
    await screen.settle();
    expect(screen.frame()).toContain('Tor bridge: Snowflake WebRTC');
    screen.mockInput.pressTab();
    await screen.settle();
    expect(bridges).toEqual(['turned']);
  });

  it('keeps the bridge off the screen until something needs it', async () => {
    const bridges: string[] = [];
    const screen = await draw(
      <ReceiveInputScreen
        bridge="webrtc"
        onBridge={() => bridges.push('turned')}
        onAccept={() => {}}
        onCancel={() => {}}
      />,
    );
    // An empty field, and then a code whose fallback is Nostr: neither
    // starts Tor, so the bridge is a setting with nothing to set.
    expect(screen.frame()).not.toContain('Tor bridge');
    await screen.mockInput.pasteBracketedText(code(16));
    await screen.settle();
    expect(screen.frame()).toContain('A Code Exchange code');
    expect(screen.frame()).not.toContain('Tor bridge');
    screen.mockInput.pressTab();
    await screen.settle();
    expect(bridges).toEqual([]);
  });

  it('names the bridge for an anonymous code, and says why', async () => {
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={() => {}}
        onCancel={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText(code(16, true));
    await screen.settle();
    expect(screen.frame()).toContain('anonymous, so its fallback is over Tor');
    expect(screen.frame()).toContain('Tor bridge: Snowflake WebSocket');
  });
});

describe('the app', () => {
  it('opens on the choice between sending and receiving', async () => {
    const screen = await draw(<App onExit={() => {}} />);
    const frame = screen.frame();
    expect(frame).toContain('Send');
    expect(frame).toContain('Receive');
    expect(frame).toContain('Paste a PIN, a code, or an onion address');
  });

  it('goes from the home screen into the path picker and back', async () => {
    const screen = await draw(<App onExit={() => {}} />);
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(screen.frame()).toContain('space mark');
    screen.mockInput.pressEscape();
    await screen.settle();
    expect(screen.frame()).toContain('Send files and folders');
  });

  it('goes from the home screen into the receive field', async () => {
    const screen = await draw(<App onExit={() => {}} />);
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(screen.frame()).toContain('Paste what the sender gave you');
  });

  it('asks where to save once the code is in, and not before', async () => {
    const screen = await draw(<App onExit={() => {}} />);
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(screen.frame()).toContain('Paste what the sender gave you');
    expect(screen.frame()).not.toContain('where to save');
    await screen.mockInput.pasteBracketedText(ONION);
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(screen.frame()).toContain('where to save');
    expect(screen.frame()).toContain('tab save here');
  });

  it('asks where to save a Code Exchange code’s file too', async () => {
    const screen = await draw(<App onExit={() => {}} />);
    screen.mockInput.pressArrow('down');
    screen.mockInput.pressEnter();
    await screen.settle();
    await screen.mockInput.pasteBracketedText(code(16));
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(screen.frame()).toContain('where to save');
  });

  it.skipIf(ACCESS_CHECKS_BYPASSED)(
    'says so when the folder picked cannot be saved into',
    async () => {
      const root = await tree();
      const locked = join(root, 'locked');
      await mkdir(locked);
      const restore = await denyAccess(locked, 'write');
      const was = process.cwd();
      process.chdir(locked);
      try {
        const screen = await draw(<App onExit={() => {}} />);
        screen.mockInput.pressArrow('down');
        screen.mockInput.pressEnter();
        await screen.settle();
        await screen.mockInput.pasteBracketedText(ONION);
        screen.mockInput.pressEnter();
        await screen.settle();
        // The picker opens in the working directory, which is the one that
        // cannot be written to, so taking it is refused there.
        screen.mockInput.pressTab();
        await screen.settle();
        expect(screen.frame()).toContain('Cannot save files in');
        expect(screen.frame()).toContain('where to save');
      } finally {
        process.chdir(was);
        await restore();
      }
    },
  );

  it('leaves with the status a shell gives an interrupted process', async () => {
    const left: number[] = [];
    const screen = await draw(<App onExit={(status) => left.push(status)} />);
    screen.mockInput.pressCtrlC();
    await screen.settle();
    expect(left).toEqual([130]);
  });
});

describe('the run screen', () => {
  it('shows a long code in a box of its own, takes a response, and ends', async () => {
    const code = 'PT01'.repeat(300);
    let answered: string | null = null;
    const screen = await draw(
      <Run
        title="Send · Code Exchange"
        start={async (presenter) => {
          presenter.say('Give the receiver this code:');
          presenter.hand(code);
          presenter.status('Checking relays for the fallback...');
          answered = await presenter.readCode(
            "Paste the receiver's response: ",
            async (container) => new TextDecoder().decode(container),
          );
          presenter.progress(50, 100);
          presenter.say('Sent notes.txt');
          return 0;
        }}
        onFinished={() => {}}
      />,
    );
    const frame = screen.frame();
    expect(frame).toContain('Give the receiver this code:');
    expect(frame).toContain(`code · ${code.length} characters`);
    expect(frame).toContain('Press tab to copy it to the clipboard');
    expect(frame).toContain('Checking relays for the fallback');
    expect(frame).toContain("Paste the receiver's response");
    // The code is far longer than the screen, so only its start is on it.
    expect(frame).toContain('PT01PT01');
    expect(answered).toBeNull();
  });

  it('says why a code was refused and asks for it again', async () => {
    const screen = await draw(
      <Run
        title="Receive · Code Exchange"
        start={async (presenter) => {
          await presenter.readCode('Paste the code: ', async () => 'taken');
          return 0;
        }}
        onFinished={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText('not-a-code');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(screen.frame()).toContain('not a complete pTransfer code');
    expect(screen.frame()).toContain('Paste the code');
  });

  it('stays up with what went wrong and leaves with a failure', async () => {
    const left: number[] = [];
    const screen = await draw(
      <Run
        title="Send · Tor Onion Service"
        start={() => Promise.reject(new Error('The circuit would not open'))}
        onFinished={(status) => left.push(status)}
      />,
    );
    expect(screen.frame()).toContain('The circuit would not open');
    expect(screen.frame()).toContain('enter quit');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(left).toEqual([1]);
  });

  it('hands over a Tor address and password under a key each', async () => {
    const screen = await draw(
      <Run
        title="Send · Tor Onion Service"
        start={async (presenter) => {
          presenter.hand(`${ONION}`, 'address');
          presenter.hand('ABCD-EFGH-JKLM', 'password');
          return await new Promise<number>(() => {});
        }}
        onFinished={() => {}}
      />,
    );
    const frame = screen.frame();
    expect(frame).toContain('1. address:');
    expect(frame).toContain('2. password: ABCD-EFGH-JKLM');
    expect(frame).toContain('Press 1 or 2 to copy');
  });

  it('shows a rotated PIN where the last one was, not beside it', async () => {
    let rotate: (() => void) | null = null;
    const screen = await draw(
      <Run
        title="Send · PIN Exchange"
        start={(presenter) => {
          presenter.hand('AbCDefG23hjk', 'PIN');
          rotate = () => presenter.hand('mnPQrst45uvw', 'PIN');
          return new Promise<number>(() => {});
        }}
        onFinished={() => {}}
      />,
    );
    expect(screen.frame()).toContain('PIN: AbCDefG23hjk');
    act(() => rotate?.());
    await screen.settle();
    const frame = screen.frame();
    expect(frame).toContain('PIN: mnPQrst45uvw');
    // The one that rotated away is gone, not listed above its replacement.
    expect(frame).not.toContain('AbCDefG23hjk');
    expect(frame).toContain('Press c to copy');
  });

  it('drops the copy note when the PIN it was about rotates away', async () => {
    let rotate: (() => void) | null = null;
    const screen = await draw(
      <Run
        title="Send · PIN Exchange"
        start={(presenter) => {
          presenter.hand('AbCDefG23hjk', 'PIN');
          rotate = () => presenter.hand('mnPQrst45uvw', 'PIN');
          return new Promise<number>(() => {});
        }}
        onFinished={() => {}}
      />,
    );
    screen.mockInput.pressKey('c');
    await screen.settle();
    // The note stands in the hint's place, whichever of the two it is.
    expect(screen.frame()).not.toContain('Press c to copy');
    act(() => rotate?.());
    await screen.settle();
    // What the clipboard holds is no longer what is on screen, so the note
    // saying it was copied goes with the PIN it named.
    const frame = screen.frame();
    expect(frame).not.toContain('Copied');
    expect(frame).not.toContain('would not take');
    expect(frame).toContain('Press c to copy');
  });

  it('runs what the transfer offers under the key it offered it', async () => {
    const refreshed: number[] = [];
    const screen = await draw(
      <Run
        title="Send · PIN Exchange"
        start={(presenter) => {
          presenter.hand('AbCDefG23hjk', 'PIN');
          presenter.action('r', 'a fresh PIN', () => refreshed.push(1));
          return new Promise<number>(() => {});
        }}
        onFinished={() => {}}
      />,
    );
    expect(screen.frame()).toContain('r a fresh PIN');
    screen.mockInput.pressKey('r');
    await screen.settle();
    expect(refreshed).toEqual([1]);
  });

  it('says why a confirmation code was refused and asks for it again', async () => {
    const taken: string[] = [];
    const screen = await draw(
      <Run
        title="Send · PIN Exchange"
        start={async (presenter) => {
          taken.push(
            await presenter.readWord(
              "The receiver's confirmation code: ",
              (text) => {
                if (text !== 'RIGHT') throw new Error('That is not the code');
                return text;
              },
            ),
          );
          return 0;
        }}
        onFinished={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText('WRONG');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(screen.frame()).toContain('That is not the code');
    expect(taken).toEqual([]);
    await screen.mockInput.pasteBracketedText('RIGHT');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(taken).toEqual(['RIGHT']);
  });

  it('shows and takes a confirmation code in capitals', async () => {
    const taken: string[] = [];
    const screen = await draw(
      <Run
        title="Send · PIN Exchange"
        start={async (presenter) => {
          taken.push(
            await presenter.readWord(
              "The receiver's confirmation code: ",
              (text) => text,
              { uppercase: true },
            ),
          );
          return await new Promise<number>(() => {});
        }}
        onFinished={() => {}}
      />,
    );
    await screen.mockInput.typeText('ab');
    await screen.mockInput.pasteBracketedText('cd-efgh');
    await screen.settle();
    expect(screen.frame()).toContain('ABCD-EFGH');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(taken).toEqual(['ABCD-EFGH']);
  });

  it('keeps the case of a PIN as typed', async () => {
    const taken: string[] = [];
    const screen = await draw(
      <Run
        title="Receive · PIN Exchange"
        start={async (presenter) => {
          taken.push(
            await presenter.readWord("The sender's PIN: ", (text) => text),
          );
          return await new Promise<number>(() => {});
        }}
        onFinished={() => {}}
      />,
    );
    await screen.mockInput.typeText('AbCDefG23hjk');
    screen.mockInput.pressEnter();
    await screen.settle();
    expect(taken).toEqual(['AbCDefG23hjk']);
  });

  it('answers the first question with the PIN the screen before it took', async () => {
    const taken: string[] = [];
    const screen = await draw(
      <Run
        title="Receive · PIN Exchange"
        firstWord="AbCDefG23hjk"
        start={async (presenter) => {
          taken.push(
            await presenter.readWord("The sender's PIN: ", (text) => text),
          );
          presenter.status('Searching for sender...');
          return await new Promise<number>(() => {});
        }}
        onFinished={() => {}}
      />,
    );
    expect(taken).toEqual(['AbCDefG23hjk']);
    // Nothing was asked: the question was already answered.
    expect(screen.frame()).not.toContain("The sender's PIN");
    expect(screen.frame()).toContain('Searching for sender');
  });

  it('takes a whole response, however far past a field’s own cap it runs', async () => {
    const whole = code(16);
    let answered: string | null = null;
    const screen = await draw(
      <Run
        title="Send · Code Exchange"
        start={async (presenter) => {
          answered = await presenter.readCode(
            "Paste the receiver's response: ",
            async (container) => String(container.length),
          );
          return 0;
        }}
        onFinished={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText(whole);
    screen.mockInput.pressEnter();
    await screen.settle();
    // A code cut short does not decode, and the screen would be asking again.
    expect(screen.frame()).not.toContain('not a complete pTransfer code');
    expect(answered).not.toBeNull();
  });

  it('copies what a drag over a long code selects', async () => {
    const code = 'PT01'.repeat(300);
    const screen = await draw(
      <Run
        title="Send · Code Exchange"
        start={async (presenter) => {
          presenter.hand(code);
          return await presenter.readCode('Paste it: ', async () => 0);
        }}
        onFinished={() => {}}
      />,
    );
    const rows = screen.frame().split('\n');
    const row = rows.findIndex((line) => line.includes('PT01PT01'));
    const column = rows[row]?.indexOf('PT01') ?? -1;
    expect(row).toBeGreaterThan(-1);
    await screen.mockMouse.drag(column, row, column + 7, row);
    await screen.settle();
    // Part of the code is what the drag took, and the note says so rather
    // than calling it the code.
    expect(screen.frame()).toContain('Copied the selection to the clipboard');
    expect(screen.frame()).not.toContain('Press tab to copy');
  });

  it('copies the whole code from a drag that starts on its box and ends past it', async () => {
    const code = 'PT01'.repeat(300);
    const screen = await draw(
      <Run
        title="Send · Code Exchange"
        start={async (presenter) => {
          presenter.hand(code);
          return await presenter.readCode('Paste it: ', async () => 0);
        }}
        onFinished={() => {}}
      />,
    );
    const rows = screen.frame().split('\n');
    const title = rows.findIndex((line) => line.includes('code · 1200'));
    const field = rows.findIndex((line) => line.includes('paste here'));
    expect(title).toBeGreaterThan(-1);
    expect(field).toBeGreaterThan(title);
    // From the box's title row, which is no text, down to the field for the
    // answer: the drag crosses the note and the question on the way, and what
    // is copied is the code and nothing else.
    await screen.mockMouse.drag(40, title, 40, field);
    await screen.settle();
    expect(screen.frame()).toContain('Copied the code to the clipboard');
  });

  it('copies from where a drag into repeated text starts to the end', async () => {
    const code = 'PT01'.repeat(300);
    const sent: string[] = [];
    const screen = await draw(
      <Run
        title="Send · Code Exchange"
        start={async (presenter) => {
          presenter.hand(code);
          return await presenter.readCode('Paste it: ', async () => 0);
        }}
        onFinished={() => {}}
      />,
    );
    screen.renderer.copyToClipboardOSC52 = (text: string) => {
      sent.push(text);
      return true;
    };
    const rows = screen.frame().split('\n');
    const row = rows.findIndex((line) => line.includes('PT01PT01'));
    const line = rows[row] ?? '';
    const column = line.indexOf('PT01');
    // The box wraps the code at its width, and the scrollbar draws over the
    // last column of it.
    const perRow = line.indexOf('▀') - column + 1;
    expect(perRow).toBeGreaterThan(0);
    const field = rows.findIndex((line) => line.includes('paste here'));
    // From ten characters into the third row, out past the bottom of the
    // box: the code repeats every four characters, so the run selected also
    // sits at its start, and what is copied must begin where the drag did.
    await screen.mockMouse.drag(column + 10, row + 2, 40, field);
    await screen.settle();
    expect(sent).toEqual([code.slice(2 * perRow + 10)]);
    expect(screen.frame()).toContain('Copied the selection to the clipboard');
  });

  it('copies a one-line value a drag selects, without its label', async () => {
    const screen = await draw(
      <Run
        title="Receive · Tor"
        start={async (presenter) => {
          presenter.hand('abcdefghijklmnop.onion', 'address');
          return await presenter.readCode('Paste it: ', async () => 0);
        }}
        onFinished={() => {}}
      />,
    );
    const rows = screen.frame().split('\n');
    const row = rows.findIndex((line) => line.includes('address: abcdef'));
    const column = rows[row]?.indexOf('address:') ?? -1;
    expect(row).toBeGreaterThan(-1);
    // From the label to past the value's last character: the label is not
    // selectable, so the whole value and nothing else is what is taken.
    await screen.mockMouse.drag(column, row, column + 40, row);
    await screen.settle();
    expect(screen.frame()).toContain('Copied address to the clipboard');
  });

  it('copies on tab while the field for the answer has the keyboard', async () => {
    const screen = await draw(
      <Run
        title="Send · Code Exchange"
        start={async (presenter) => {
          presenter.hand('PT01'.repeat(300));
          return await presenter.readCode('Paste it: ', async () => 0);
        }}
        onFinished={() => {}}
      />,
    );
    expect(screen.frame()).toContain('Press tab to copy it to the clipboard');
    screen.mockInput.pressTab();
    await screen.settle();
    // The hint is replaced by what the copy did, whichever way it went.
    expect(screen.frame()).not.toContain('Press tab to copy');
  });
});

describe('in Spanish', () => {
  afterEach(() => {
    setLocale('en');
  });

  /**
   * The line the key hints are drawn on, which is the last one inside the
   * frame: whole when the hints fit on it, and only their tail when they wrap.
   */
  function hintLine(frame: string): string {
    const lines = frame.split('\n').filter((line) => line.trim() !== '');
    const bottom = lines.findLastIndex((line) => line.startsWith('└'));
    return (lines[bottom - 1] ?? '').replace(/│/g, '').trim();
  }

  it('opens on the choice between sending and receiving', async () => {
    setLocale('es');
    const screen = await draw(<App onExit={() => {}} />);
    const frame = screen.frame();
    expect(frame).toContain('pTransfer · Inicio');
    expect(frame).toContain('Enviar');
    expect(frame).toContain('Recibir');
    expect(frame).toContain('Pega un PIN, un código o una dirección onion');
    expect(frame).not.toContain('Paste a PIN');
    expect(hintLine(frame)).toBe('↑↓ elegir  ·  enter abrir  ·  ctrl-c salir');
  });

  it('names the three modes and the anonymous option on one line each', async () => {
    setLocale('es');
    const root = await tree();
    const screen = await draw(
      <SendMode
        paths={[join(root, 'notes.txt')]}
        onStart={() => {}}
        onCancel={() => {}}
      />,
    );
    const frame = screen.frame();
    expect(frame).toContain('Intercambio por PIN');
    expect(frame).toContain(
      'Recomendado — copia tu código y pega la respuesta',
    );
    expect(frame).toContain('Servicio onion de Tor');
    expect(frame).toContain(
      '[ ] Señalización y relay anónimos (experimental)   a para activar',
    );
    expect(hintLine(frame)).toBe('↑↓ elegir  ·  enter iniciar  ·  esc atrás');
  });

  it('reads an anonymous PIN off the field and names the bridge', async () => {
    setLocale('es');
    const screen = await draw(
      <ReceiveInputScreen
        bridge="websocket"
        onBridge={() => {}}
        onAccept={() => {}}
        onCancel={() => {}}
      />,
    );
    await screen.mockInput.pasteBracketedText(generatePin('anonymous'));
    await screen.settle();
    const frame = screen.frame();
    expect(frame).toContain('Pega lo que te dio el emisor');
    expect(frame).toContain(
      'Un PIN de Intercambio por PIN · anónimo: su negociación va por Tor',
    );
    expect(frame).toContain(
      'Puente de Tor: Snowflake WebSocket   tab para cambiar',
    );
    expect(hintLine(frame)).toBe('enter continuar  ·  esc atrás');
  });

  it('shows what was handed under a translated label, keyed on the English one', async () => {
    setLocale('es');
    let rotate: (() => void) | null = null;
    const screen = await draw(
      <Run
        title="Enviar · Intercambio por PIN"
        start={(presenter) => {
          presenter.hand('AbCDefG23hjk', 'PIN');
          presenter.hand('ABCD', 'confirmation code');
          presenter.action('r', 'a fresh PIN', () => {});
          presenter.progress(5, 100);
          rotate = () => presenter.hand('mnPQrst45uvw', 'PIN');
          return new Promise<number>(() => {});
        }}
        onFinished={() => {}}
      />,
    );
    act(() => rotate?.());
    await screen.settle();
    const frame = screen.frame();
    expect(frame).toContain('1. PIN: mnPQrst45uvw');
    expect(frame).not.toContain('AbCDefG23hjk');
    expect(frame).toContain('2. código de confirmación: ABCD');
    expect(frame).toContain('Pulsa 1 o 2 para copiar uno al portapapeles.');
    expect(frame).toContain('(5 B de 100 B)');
    expect(hintLine(frame)).toBe(
      '1-9 copiar  ·  r un PIN nuevo  ·  ctrl-c detener',
    );
  });
});
