import { Download, FileDown, RotateCcw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useCodeReceive } from '@/hooks/use-code-receive';
import { usePinReceive } from '@/hooks/use-pin-receive';
import { useTorReceive } from '@/hooks/use-tor-receive';
import { useT } from '@/i18n/locale-context';
import { derivePakeSecret, getPinLocator } from '@/lib/crypto';
import { downloadFile } from '@/lib/download-file';
import { formatFileSize, getMimeTypeDescription } from '@/lib/file-utils';
import type { ReceiveInput as ReceiveInputValue } from '@/lib/receive-input';
import { extractOnionFromUrl, extractPinFromUrl } from '@/lib/receive-link';
import type { TorBridge } from '@/lib/tor/bridge';
import type { PinKeyMaterial } from '@/lib/types';
import { AnswerReturn } from './answer-return';
import { ConfirmationCodeDisplay } from './confirmation-code-display';
import { ReceiveInput } from './receive-input';
import { TorReceiveForm } from './tor-receive-form';
import { TransferStatus } from './transfer-status';

/**
 * Which exchange the receiver's input turned out to belong to. Chosen from what
 * they pasted or scanned rather than asked for up front.
 */
type ReceiveRoute = 'none' | 'pin' | 'code' | 'tor';

export function ReceiveTab() {
  const t = useT();
  // Both hooks must be called unconditionally (React rules); the route picks
  // which one's state the UI reads.
  const {
    state: pinState,
    receivedContent: pinContent,
    confirmationCode,
    receive,
    cancel: cancelPin,
    reset: resetPin,
  } = usePinReceive();
  const {
    state: codeState,
    receivedContent: codeContent,
    startReceive,
    submitOffer,
    setSimulateNoDirect,
    cancel: cancelCode,
    reset: resetCode,
  } = useCodeReceive();
  const {
    state: torState,
    receivedContent: torContent,
    receive: receiveOverTor,
    cancel: cancelTor,
    reset: resetTor,
  } = useTorReceive();

  const [route, setRoute] = useState<ReceiveRoute>('none');
  // Failures before either hook owns the transfer, which therefore have no
  // state of their own to report through.
  const [startError, setStartError] = useState<string | null>(null);
  // Held from the moment the box hands the offer over until the hook arms its
  // offer step.
  const pendingOfferRef = useRef<Uint8Array | null>(null);
  // The onion address recognized in the box, while its password is asked for.
  const [torAddress, setTorAddress] = useState<string | null>(null);

  // Every sender QR deep-links here with its value in the fragment — a PIN, or
  // a Tor address whose password is asked for separately. Read it during the
  // first render so the input box can open prefilled.
  const [initialValue, setInitialValue] = useState(
    () =>
      extractPinFromUrl(window.location.href) ??
      extractOnionFromUrl(window.location.href) ??
      undefined,
  );

  // Strip the value back out of the URL so it does not linger in the address
  // bar or browser history.
  useEffect(() => {
    if (!initialValue) return;
    window.history.replaceState(null, '', window.location.pathname);
  }, [initialValue]);

  const isCodeExchange = route === 'code';
  const isTor = route === 'tor';
  const state = isTor ? torState : isCodeExchange ? codeState : pinState;
  const receivedContent = isTor
    ? torContent
    : isCodeExchange
      ? codeContent
      : pinContent;

  const startPinReceive = useCallback(
    async (material: PinKeyMaterial) => {
      try {
        await receive(material);
      } catch (err) {
        // receive() reports its own failures through state; reaching here
        // means the transfer never started, so hand the box back.
        console.error('Failed to start PIN receive flow:', err);
        setRoute('none');
        setStartError(
          t({
            en: 'Could not start the transfer. Please try again.',
            es: 'No se pudo iniciar la transferencia. Inténtalo de nuevo.',
          }),
        );
      }
    },
    [receive, t],
  );

  const handleSubmit = useCallback(
    async (input: ReceiveInputValue) => {
      // Spent: a later "Receive Another" must not refill the deep-linked value.
      setInitialValue(undefined);
      setStartError(null);

      if (input.kind === 'pin') {
        setRoute('pin');
        let material: PinKeyMaterial;
        try {
          // The hook wipes the scalar once its PAKE runs are done.
          material = {
            pakeSecret: await derivePakeSecret(input.pin),
            locator: getPinLocator(input.pin),
          };
        } catch (err) {
          // Nothing has started yet, so hand the box back rather than route
          // into a hook that has no failure of its own to report.
          console.error('Failed to derive the PIN key material:', err);
          setRoute('none');
          setStartError(
            t({
              en: 'Could not start the transfer. Please try again.',
              es: 'No se pudo iniciar la transferencia. Inténtalo de nuevo.',
            }),
          );
          return;
        }
        await startPinReceive(material);
        return;
      }

      if (input.kind === 'onion') {
        // Nothing starts yet: the password is a second secret, and it is
        // checked before a bootstrap that costs minutes.
        setTorAddress(input.address);
        setRoute('tor');
        return;
      }

      if (input.kind === 'offer') {
        pendingOfferRef.current = input.payload;
        setRoute('code');
        startReceive();
      }
      // 'offer-chunk' never reaches here: the scanner reassembles chunks, and
      // the paste box redirects a single chunk link to the Scan tab.
    },
    [startPinReceive, startReceive, t],
  );

  // submitOffer is a no-op until doReceive has armed its offer step, so hand
  // the offer over once the hook reports it is waiting.
  useEffect(() => {
    if (route !== 'code') return;
    if (codeState.status !== 'waiting_for_offer') return;
    const payload = pendingOfferRef.current;
    if (!payload) return;
    pendingOfferRef.current = null;
    void submitOffer(payload);
  }, [route, codeState.status, submitOffer]);

  const handleTorPassword = useCallback(
    (password: string, bridge: TorBridge) => {
      if (!torAddress) return;
      void receiveOverTor({ address: torAddress, password, bridge });
    },
    [receiveOverTor, torAddress],
  );

  const handleCancel = useCallback(() => {
    if (isTor) cancelTor();
    else if (isCodeExchange) cancelCode();
    else cancelPin();
    pendingOfferRef.current = null;
    setTorAddress(null);
    setRoute('none');
    setStartError(null);
  }, [isTor, isCodeExchange, cancelTor, cancelCode, cancelPin]);

  const handleReset = useCallback(() => {
    if (isTor) resetTor();
    else if (isCodeExchange) resetCode();
    else resetPin();
    pendingOfferRef.current = null;
    setTorAddress(null);
    setRoute('none');
    setStartError(null);
  }, [isTor, isCodeExchange, resetTor, resetCode, resetPin]);

  const handleDownload = useCallback(() => {
    if (receivedContent) {
      downloadFile(
        receivedContent.data,
        receivedContent.fileName,
        receivedContent.mimeType,
      );
    }
  }, [receivedContent]);

  const isActive =
    state.status !== 'idle' &&
    state.status !== 'error' &&
    state.status !== 'complete';
  const answerData = isCodeExchange ? codeState.answerData : undefined;
  // Covers both stints that keep the response up with a fallback already
  // running behind it — the simulated one, and a direct route that died
  // before the sender ever took the code in. The hook holds this step until
  // the sender turns up, so the response stays put either way.
  const showAnswerReturn =
    isCodeExchange && answerData && codeState.status === 'showing_answer';

  return (
    <div className="space-y-4 pt-4">
      {isTor && torAddress && state.status === 'idle' ? (
        <TorReceiveForm
          address={torAddress}
          onSubmit={handleTorPassword}
          onCancel={handleCancel}
        />
      ) : state.status === 'idle' ? (
        <>
          <ReceiveInput
            onSubmit={handleSubmit}
            initialValue={initialValue}
            error={startError}
          />

          <div className="text-xs text-muted-foreground text-center pb-2">
            {t({
              en: 'File data is encrypted before transfer. Relays or STUN may still see routing metadata.',
              es: 'Los datos del archivo se cifran antes de la transferencia. Los relays o STUN aún pueden ver metadatos de enrutamiento.',
            })}
          </div>
        </>
      ) : (
        <>
          {/* The offer is already in hand here, so the hook's brief
              "waiting for offer" step has nothing to tell the user. */}
          {state.status !== 'waiting_for_offer' && (
            <TransferStatus
              state={state}
              betweenProgressAndChunks={
                state.status === 'showing_confirmation_code' &&
                confirmationCode ? (
                  <ConfirmationCodeDisplay code={confirmationCode} />
                ) : undefined
              }
            />
          )}

          {/* The receiver's answer, carried back to the sender by hand */}
          {showAnswerReturn && answerData && (
            <AnswerReturn
              answerData={answerData}
              relayFallbackAvailable={codeState.relayFallbackAvailable}
              simulateNoDirect={codeState.simulateNoDirect}
              onSimulateNoDirectChange={setSimulateNoDirect}
              directRouteDead={codeState.directRouteDead}
            />
          )}

          {state.status === 'complete' && receivedContent && (
            <div className="space-y-4">
              <div className="p-6 border rounded-lg bg-muted/50 text-center space-y-3">
                <FileDown className="h-12 w-12 mx-auto text-muted-foreground" />
                <div>
                  <p className="font-medium truncate max-w-[300px] mx-auto">
                    {receivedContent.fileName}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {formatFileSize(receivedContent.fileSize)} &bull;{' '}
                    {getMimeTypeDescription(receivedContent.mimeType)}
                  </p>
                </div>
                <Button
                  onClick={handleDownload}
                  className="w-full max-w-[200px] bg-cyan-600 hover:bg-cyan-700 dark:bg-cyan-600 dark:hover:bg-cyan-700"
                >
                  <Download className="mr-2 h-4 w-4" />
                  {t({ en: 'Download File', es: 'Descargar archivo' })}
                </Button>
              </div>
            </div>
          )}

          <div className="flex gap-2">
            {isActive && (
              <Button
                variant="outline"
                onClick={handleCancel}
                className="flex-1"
              >
                <X className="mr-2 h-4 w-4" />
                {t({ en: 'Cancel', es: 'Cancelar' })}
              </Button>
            )}

            {(state.status === 'complete' || state.status === 'error') && (
              <Button
                variant="outline"
                onClick={handleReset}
                className="flex-1"
              >
                <RotateCcw className="mr-2 h-4 w-4" />
                {t({ en: 'Receive Another', es: 'Recibir otro' })}
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
