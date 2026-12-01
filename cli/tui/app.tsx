import type { SelectOption } from '@opentui/core';
import { useKeyboard } from '@opentui/react';
import { useState } from 'react';
import { t } from '@/lib/i18n';
import { DEFAULT_TOR_BRIDGE, type TorBridge } from '@/lib/tor/bridge';
import { parseOnionAddress } from '@/lib/tor/onion-address';
import { defaultCacheDir } from '../cache-dir';
import { receiveByCode } from '../code/receive';
import { sendByCode } from '../code/send';
import { INTERRUPTED_STATUS, interrupt } from '../interrupt';
import { receiveByPin } from '../pin/receive';
import { sendByPin } from '../pin/send';
import type { TorOptions } from '../tor/bootstrap';
import { destinationFolder } from '../transfer/files';
import { receiveOverTor } from '../transfer/tor-receive';
import { sendOverTor } from '../transfer/tor-send';
import type { Presenter } from '../ui/presenter';
import { Picker } from './picker';
import { type Accepted, ReceiveInputScreen } from './receive-input';
import { Run } from './run';
import { Gap, Note, Screen } from './screen';
import { type SendChoice, SendMode } from './send-mode';

/**
 * The terminal UI, screen by screen.
 *
 * It runs the same three flows the line interface runs, on the same engine —
 * what it adds is where they are shown and where their questions are answered.
 * The send side mirrors the tab's send tab: pick what to send, then one of the
 * three transfer modes. The receive side mirrors the tab's receive screen:
 * one field, the mode read off what is pasted or typed into it, and then where
 * to save what is coming — that question is always asked, and asked after the
 * PIN or the code, since until then there is nothing to save.
 *
 * PIN Exchange is the mode the screens are worth most to: its PIN rotates
 * while it waits and can be replaced on demand, which is a line that has to be
 * rewritten rather than printed again.
 */

/** A transfer waiting to be started, and what to call its screen. */
interface Running {
  title: string;
  start(presenter: Presenter): Promise<number>;
  /** An answer the screen before this one already took in; see `TuiPresenterOptions`. */
  firstCode?: string;
  firstWord?: string;
}

type Stage =
  | { name: 'home' }
  | { name: 'send-pick' }
  | { name: 'send-mode'; paths: string[] }
  | { name: 'receive-ask' }
  | { name: 'receive-folder'; accepted: Accepted }
  | { name: 'run'; running: Running };

function homeOptions(): SelectOption[] {
  return [
    {
      name: t({ en: 'Send', es: 'Enviar' }),
      description: t({
        en: 'Pick files and folders, then how to carry them across',
        es: 'Elige archivos y carpetas, y luego cómo hacerlos llegar',
      }),
      value: 'send',
    },
    {
      name: t({ en: 'Receive', es: 'Recibir' }),
      description: t({
        en: 'Paste a PIN, a code, or an onion address',
        es: 'Pega un PIN, un código o una dirección onion',
      }),
      value: 'receive',
    },
  ];
}

/** Tor's defaults, with the bridge the screen before this one chose. */
function torOptionsFor(bridge: TorBridge): TorOptions {
  return { refreshDirectory: false, bridge };
}

export function App({ onExit }: { onExit(status: number): void }) {
  const [stage, setStage] = useState<Stage>({ name: 'home' });
  // Where the folder picker opens: the working directory the first time, and
  // after that wherever the last receive was saved.
  const [folder, setFolder] = useState(process.cwd());
  const [bridge, setBridge] = useState<TorBridge>(DEFAULT_TOR_BRIDGE);

  useKeyboard((key) => {
    if (key.ctrl && key.name === 'c') {
      // A running transfer owns circuits, a part file and a peer that is
      // waiting: its own teardown takes those down and leaves with the status
      // a shell gives an interrupted process. It is called, not signalled: a
      // process that sends itself SIGINT on Windows ends on the spot. With no
      // transfer to take down there is nothing to do but leave.
      if (stage.name !== 'run' || !interrupt()) onExit(INTERRUPTED_STATUS);
    }
  });

  const startSend = (choice: SendChoice) => {
    const torOptions = torOptionsFor(choice.bridge);
    const common = {
      content: choice.content,
      anonymous: choice.anonymous,
      torOptions,
      cacheDir: defaultCacheDir(),
      verbose: false,
    };
    const running: Running =
      choice.mode === 'pin'
        ? {
            title: t({
              en: 'Send · PIN Exchange',
              es: 'Enviar · Intercambio por PIN',
            }),
            start: (presenter) => sendByPin({ ...common, presenter }),
          }
        : choice.mode === 'code'
          ? {
              title: t({
                en: 'Send · Code Exchange',
                es: 'Enviar · Intercambio por código',
              }),
              start: (presenter) => sendByCode({ ...common, presenter }),
            }
          : {
              title: t({
                en: 'Send · Tor Onion Service',
                es: 'Enviar · Servicio onion de Tor',
              }),
              start: (presenter) =>
                sendOverTor({
                  content: choice.content,
                  torOptions,
                  verbose: false,
                  presenter,
                }),
            };
    setStage({ name: 'run', running });
  };

  // `into` has been through `destinationFolder` — the picker will not hand
  // over a folder that has not — which is the check the line interface does
  // to `--out` before it bootstraps.
  const startReceive = (accepted: Accepted, into: string) => {
    setFolder(into);
    const torOptions = torOptionsFor(bridge);
    if (accepted.kind === 'pin') {
      setStage({
        name: 'run',
        running: {
          title: t({
            en: 'Receive · PIN Exchange',
            es: 'Recibir · Intercambio por PIN',
          }),
          // The PIN is what the screen before this one read the mode off, so
          // it answers the engine's own request for one rather than asking
          // the same question twice.
          firstWord: accepted.pin,
          start: (presenter) =>
            receiveByPin({
              folder: into,
              simulateNoDirect: false,
              torOptions,
              cacheDir: defaultCacheDir(),
              verbose: false,
              presenter,
            }),
        },
      });
      return;
    }
    if (accepted.kind === 'offer') {
      setStage({
        name: 'run',
        running: {
          title: t({
            en: 'Receive · Code Exchange',
            es: 'Recibir · Intercambio por código',
          }),
          firstCode: accepted.code,
          start: (presenter) =>
            receiveByCode({
              folder: into,
              simulateNoDirect: false,
              torOptions,
              cacheDir: defaultCacheDir(),
              verbose: false,
              presenter,
            }),
        },
      });
      return;
    }
    // The address came through `classifyReceiveText`, which parses it, so
    // this cannot fail; going back to the field is what it would mean if it
    // did.
    const parsed = parseOnionAddress(accepted.address);
    if (!parsed) {
      setStage({ name: 'receive-ask' });
      return;
    }
    setStage({
      name: 'run',
      running: {
        title: t({
          en: 'Receive · Tor Onion Service',
          es: 'Recibir · Servicio onion de Tor',
        }),
        start: (presenter) =>
          receiveOverTor({
            parsed,
            folder: into,
            torOptions,
            verbose: false,
            presenter,
          }),
      },
    });
  };

  switch (stage.name) {
    case 'home':
      return (
        <Screen
          title={t({ en: 'Home', es: 'Inicio' })}
          hints={[
            t({ en: '↑↓ choose', es: '↑↓ elegir' }),
            t({ en: 'enter open', es: 'enter abrir' }),
            t({ en: 'ctrl-c quit', es: 'ctrl-c salir' }),
          ]}
        >
          <Note>
            {t({
              en: 'Send files and folders, or receive what someone is sending.',
              es: 'Envía archivos y carpetas, o recibe lo que alguien te envía.',
            })}
          </Note>
          <Gap />
          <box style={{ height: 6 }}>
            <select
              focused
              options={homeOptions()}
              showDescription
              onSelect={(_, option) =>
                setStage(
                  option?.value === 'send'
                    ? { name: 'send-pick' }
                    : { name: 'receive-ask' },
                )
              }
              style={{ flexGrow: 1 }}
            />
          </box>
        </Screen>
      );

    case 'send-pick':
      return (
        <Picker
          mode="paths"
          start={process.cwd()}
          title={t({
            en: 'Send · what to send',
            es: 'Enviar · qué enviar',
          })}
          onDone={(paths) => setStage({ name: 'send-mode', paths })}
          onCancel={() => setStage({ name: 'home' })}
        />
      );

    case 'send-mode':
      return (
        <SendMode
          paths={stage.paths}
          onStart={startSend}
          onCancel={() => setStage({ name: 'send-pick' })}
        />
      );

    case 'receive-ask':
      return (
        <ReceiveInputScreen
          bridge={bridge}
          onBridge={() =>
            setBridge((was) => (was === 'websocket' ? 'webrtc' : 'websocket'))
          }
          onAccept={(accepted) =>
            setStage({ name: 'receive-folder', accepted })
          }
          onCancel={() => setStage({ name: 'home' })}
        />
      );

    case 'receive-folder':
      return (
        <Picker
          mode="folder"
          start={folder}
          title={t({
            en: 'Receive · where to save',
            es: 'Recibir · dónde guardar',
          })}
          accept={destinationFolder}
          onDone={([chosen]) => {
            if (chosen) startReceive(stage.accepted, chosen);
          }}
          onCancel={() => setStage({ name: 'receive-ask' })}
        />
      );

    case 'run':
      return (
        <Run
          title={stage.running.title}
          start={stage.running.start}
          firstCode={stage.running.firstCode}
          firstWord={stage.running.firstWord}
          onFinished={onExit}
        />
      );
  }
}
