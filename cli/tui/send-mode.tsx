import type { SelectOption } from '@opentui/core';
import { useKeyboard } from '@opentui/react';
import { useEffect, useRef, useState } from 'react';
import { formatFileSize } from '@/lib/file-utils';
import { t } from '@/lib/i18n';
import {
  DEFAULT_TOR_BRIDGE,
  TOR_BRIDGE_LABELS,
  type TorBridge,
} from '@/lib/tor/bridge';
import type { TransferSource } from '@/lib/transfer-source';
import { openSelection, type Selection } from '../transfer/selection';
import { torSendCaution, torSendRefusal } from '../transfer/tor-send';
import { Gap, Note, Problem, Screen } from './screen';
import { theme } from './theme';

/**
 * The send screen's mode choice — the tab's three transfer modes, in the same
 * order and with the same names, so that what a person learns in one place
 * holds in the other.
 *
 */

export type SendMode = 'pin' | 'code' | 'tor';

/** Whether a chosen option is one of the three modes, rather than nothing. */
function isSendMode(value: unknown): value is SendMode {
  return value === 'pin' || value === 'code' || value === 'tor';
}

export interface SendChoice {
  mode: SendMode;
  content: TransferSource;
  bridge: TorBridge;
}

function modeOptions(): SelectOption[] {
  return [
    {
      name: t({ en: 'Code Exchange', es: 'Intercambio por código' }),
      description: t({
        en: 'Recommended — copy your code and paste the reply',
        es: 'Recomendado — copia tu código y pega la respuesta',
      }),
      value: 'code',
    },
    {
      name: t({ en: 'PIN Exchange', es: 'Intercambio por PIN' }),
      description: t({
        en: 'Can’t copy and paste both ways? Read out a PIN instead',
        es: 'Si no puedes copiar y pegar en ambos sentidos, dicta un PIN',
      }),
      value: 'pin',
    },
    {
      name: t({ en: 'Tor Onion Service', es: 'Servicio onion de Tor' }),
      description: t({
        en: 'Publish an onion service and carry its address and password',
        es: 'Publica un servicio onion y pasa su dirección y contraseña',
      }),
      value: 'tor',
    },
  ];
}

export function SendMode({
  paths,
  onStart,
  onCancel,
}: {
  paths: string[];
  onStart(choice: SendChoice): void;
  onCancel(): void;
}) {
  const [opened, setOpened] = useState<Selection | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [mode, setMode] = useState<SendMode>('code');
  const [refusal, setRefusal] = useState<string | null>(null);
  // The bridge key and Enter can arrive in the same terminal read.
  const bridgeRef = useRef<TorBridge>(DEFAULT_TOR_BRIDGE);
  const [bridge, setBridge] = useState(bridgeRef.current);
  // The highlighted row, for the same reason: an arrow key and the key after
  // it can arrive in one terminal read, and `mode` would still be the row the
  // person has already moved off.
  const highlighted = useRef<SendMode>('code');

  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const selection = await openSelection(paths);
        if (current) setOpened(selection);
      } catch (error) {
        if (current) {
          setFailure(error instanceof Error ? error.message : String(error));
        }
      }
    })();
    return () => {
      current = false;
    };
  }, [paths]);

  useKeyboard((key) => {
    if (key.name === 'escape') {
      onCancel();
      return;
    }
    // Only where there is a row to see it on: a key that quietly changed a
    // setting the screen is not showing is a setting nobody chose.
    if (key.name === 'b' && highlighted.current === 'tor') {
      bridgeRef.current =
        bridgeRef.current === 'websocket' ? 'webrtc' : 'websocket';
      setBridge(bridgeRef.current);
    }
  });

  const start = (chosen: SendMode) => {
    if (!opened) return;
    if (chosen === 'tor') {
      const no = torSendRefusal(opened.source);
      if (no) {
        setRefusal(no);
        return;
      }
    }
    onStart({
      mode: chosen,
      content: opened.source,
      bridge: bridgeRef.current,
    });
  };

  const usesTor = mode === 'tor';
  const caution =
    opened && mode === 'tor' ? torSendCaution(opened.source) : null;

  return (
    <Screen
      title={t({ en: 'Send', es: 'Enviar' })}
      hints={[
        t({ en: '↑↓ choose', es: '↑↓ elegir' }),
        t({ en: 'enter start', es: 'enter iniciar' }),
        t({ en: 'esc back', es: 'esc atrás' }),
      ]}
    >
      {failure ? (
        <Problem>{failure}</Problem>
      ) : !opened ? (
        <Note>
          {t({
            en: 'Reading what was marked...',
            es: 'Leyendo lo marcado...',
          })}
        </Note>
      ) : (
        <text fg={theme.good}>
          {opened.source.archive
            ? t({
                en: `${opened.fileCount} files · ${formatFileSize(opened.source.estimatedSize)} as ${opened.source.name}`,
                es: `${opened.fileCount} ${opened.fileCount === 1 ? 'archivo' : 'archivos'} · ${formatFileSize(opened.source.estimatedSize)} como ${opened.source.name}`,
              })
            : `${opened.source.name} · ${formatFileSize(opened.source.estimatedSize)}`}
        </text>
      )}
      {opened && opened.skipped.length > 0 && (
        <Note>
          {t({
            en:
              opened.skipped.length === 1
                ? 'Leaving out 1 symbolic link or special file, which the ZIP does not carry'
                : `Leaving out ${opened.skipped.length} symbolic links or special files, which the ZIP does not carry`,
            es:
              opened.skipped.length === 1
                ? 'Se omite 1 enlace simbólico o archivo especial, que el ZIP no incluye'
                : `Se omiten ${opened.skipped.length} enlaces simbólicos o archivos especiales, que el ZIP no incluye`,
          })}
        </Note>
      )}
      <Gap />
      <box style={{ height: 8 }}>
        <select
          focused
          // The tab's own default.
          selectedIndex={0}
          options={modeOptions()}
          showDescription
          onChange={(_, option) => {
            if (isSendMode(option?.value)) {
              highlighted.current = option.value;
              setMode(option.value);
            }
          }}
          onSelect={(_, option) => {
            if (isSendMode(option?.value)) start(option.value);
          }}
          style={{ flexGrow: 1 }}
        />
      </box>
      <Gap />
      {usesTor && (
        <text fg={theme.heading}>
          {t({
            en: `Tor bridge: ${TOR_BRIDGE_LABELS[bridge]}   b to change`,
            es: `Puente de Tor: ${TOR_BRIDGE_LABELS[bridge]}   b para cambiar`,
          })}
        </text>
      )}
      {caution && <Note>{caution}</Note>}
      <Gap />
      {refusal && <Problem>{refusal}</Problem>}
    </Screen>
  );
}
