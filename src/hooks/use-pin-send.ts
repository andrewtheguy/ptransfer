import { useCallback, useMemo, useRef, useState } from 'react';
import { BROWSER_EXCHANGE_HOST } from '@/lib/code-exchange/browser-host';
import { hangUp } from '@/lib/code-exchange/hang-up';
import {
  completeSend,
  createSenderOffer,
  readAnswer,
  type SenderFallback,
  startSenderFallback,
} from '@/lib/code-exchange/send';
import { describeSendSource } from '@/lib/code-exchange/source';
import type { DuplexChannel } from '@/lib/duplex-channel';
import { P2PConnectionError } from '@/lib/errors';
import { t } from '@/lib/i18n';
import type { TransferState } from '@/lib/nostr';
import {
  type ContentType,
  carryOfferForAnswer,
  DEFAULT_RELAYS,
  type NostrClient,
} from '@/lib/nostr';
import {
  ANSWER_WAIT_TIMEOUT_MS,
  CONFIRM_CODE_ENTRY_TIMEOUT_MS,
  confirmationCodeMatches,
  confirmPinClaim,
  OFFER_RETRY_MS,
  type PinRendezvous,
  startPinRendezvous,
} from '@/lib/pin-exchange/send';
import { openPinSignaling } from '@/lib/pin-exchange/signaling';
import type { TransferSource } from '@/lib/transfer-source';
import type { WebRTCConnection } from '@/lib/webrtc';

/**
 * PIN Exchange from the send tab, on the handshake in
 * `lib/pin-exchange/send.ts` and the Code Exchange session it sets up. The
 * CLI's counterpart is `cli/pin/send.ts`, on the same two.
 *
 */

export interface UsePinSendReturn {
  state: TransferState;
  pin: string | null;
  send: (content: TransferSource) => Promise<void>;
  cancel: () => void;
  /**
   * Mint and publish a fresh PIN immediately, invalidating every previously
   * shown PIN, without redoing file read / key generation / relay connection.
   * No-op unless a transfer is waiting for a receiver.
   */
  refreshPin: () => Promise<void>;
  /**
   * Submit the confirmation code the receiver read out. Returns whether it
   * matched; a mismatch leaves the transfer parked so typos are retryable.
   *
   * Note there is no getter for the expected code. The sender must learn it
   * from the receiver over a channel an attacker who stole the PIN does not
   * control — showing it here would defeat the entire mechanism.
   */
  submitConfirmationCode: (code: string) => boolean;
}

export function usePinSend(): UsePinSendReturn {
  const [state, setState] = useState<TransferState>({ status: 'idle' });
  const [pin, setPin] = useState<string | null>(null);

  const cancelledRef = useRef(false);
  const sendingRef = useRef(false);
  // A cancelled run can still be settling after the next send starts.
  const runIdRef = useRef(0);
  const releaseRef = useRef<(() => void) | null>(null);
  // Set while a transfer is waiting for a receiver; null otherwise.
  const refreshPinRef = useRef<(() => Promise<void>) | null>(null);
  // Both set only while the send is parked on the confirmation code: the value
  // to match, and the resolver that releases the gate once it does. Kept in
  // refs rather than state so the expected code never reaches a render tree.
  const expectedConfirmationCodeRef = useRef<string | null>(null);
  const confirmationCodeAcceptRef = useRef<(() => void) | null>(null);

  const refreshPin = useCallback(async () => {
    await refreshPinRef.current?.();
  }, []);

  const submitConfirmationCode = useCallback((code: string): boolean => {
    const expected = expectedConfirmationCodeRef.current;
    if (!expected) return false;
    if (!confirmationCodeMatches(code, expected)) return false;
    confirmationCodeAcceptRef.current?.();
    return true;
  }, []);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    sendingRef.current = false;
    refreshPinRef.current = null;
    expectedConfirmationCodeRef.current = null;
    confirmationCodeAcceptRef.current = null;
    releaseRef.current?.();
    releaseRef.current = null;
    setPin(null);
    setState({ status: 'idle' });
  }, []);

  const send = useCallback(async (content: TransferSource) => {
    // Guard against concurrent invocations
    if (sendingRef.current) return;
    sendingRef.current = true;
    cancelledRef.current = false;
    const runId = ++runIdRef.current;
    const superseded = () => runIdRef.current !== runId;
    const abandoned = () => cancelledRef.current || superseded();

    // What this run holds open, closed by this run whoever owns the ref by
    // then — and by cancel, which reaches it through releaseRef.
    let client: NostrClient | null = null;
    let fallback: SenderFallback | null = null;
    let rendezvous: PinRendezvous | null = null;
    let rtc: WebRTCConnection | null = null;
    let channel: DuplexChannel | null = null;
    // A cancel tells a receiver mid-transfer why the connection is going
    // away; any other exit has already said what happened.
    const release = (cancelling = false) => {
      if (cancelling) hangUp(rtc, channel);
      else rtc?.close();
      rtc = null;
      channel = null;
      fallback?.close();
      fallback = null;
      rendezvous?.close();
      rendezvous = null;
      client?.close();
      client = null;
    };
    const cancelRelease = () => release(true);
    releaseRef.current = cancelRelease;

    const contentType: ContentType = 'file';

    try {
      const described = describeSendSource(content);
      if ('error' in described) {
        setState({ status: 'error', message: described.error });
        return;
      }
      const { metadata } = described;
      const { fileName, fileSize, mimeType } = metadata;
      const fileMetadata = { fileName, fileSize, mimeType };

      if (abandoned()) return;

      fallback = startSenderFallback({
        fileSize: metadata.fileSize,
        host: BROWSER_EXCHANGE_HOST,
        isCancelled: abandoned,
      });
      const preparedFallback = fallback;

      client = await openPinSignaling({
        isCancelled: abandoned,
        report: (message) => {
          if (!abandoned()) setState({ status: 'connecting', message });
        },
      });
      if (!client || abandoned()) return;
      const nostr = client;

      setState({
        status: 'waiting_for_receiver',
        message: t({
          en: 'Waiting for receiver...',
          es: 'Esperando al receptor...',
        }),
        contentType,
        fileMetadata,
        useWebRTC: true,
        currentRelays: nostr.getRelays(),
        totalRelays: DEFAULT_RELAYS.length,
      });

      rendezvous = startPinRendezvous({
        client: nostr,
        relays: DEFAULT_RELAYS,
        isCancelled: abandoned,
        onPin: setPin,
      });
      const session = rendezvous;
      refreshPinRef.current = () => session.refresh();

      let claim: Awaited<typeof session.claimed>;
      try {
        claim = await session.claimed;
      } finally {
        // The ref belongs to whichever run is current, as in the outer
        // finally: a superseded run clearing it would take away the button
        // the replacement's PIN is being refreshed by.
        if (!superseded()) refreshPinRef.current = null;
      }

      if (abandoned()) return;

      // First-claim lockout: rotation has stopped and every retained PIN is
      // dead, so there is nothing left to display.
      setPin(null);

      // Mutual proof plus metadata delivery: the confirm is sealed under the
      // session's confirm key, which only the matching PAKE peer holds, so
      // publishing it is this side's PIN proof in the reverse direction.
      const { expectedCode, signalsKey } = await confirmPinClaim({
        client: nostr,
        rendezvous: session,
        claim,
        metadata,
      });

      if (abandoned()) return;

      // The offer is built while the operator types the code. It is
      // published only past the gate below, but gathering its candidates and
      // waiting on the fallback's relays need no human, so they need not
      // wait for one either.
      let offerOnScreen = false;
      const offerBuild = createSenderOffer({
        metadata,
        host: BROWSER_EXCHANGE_HOST,
        fallback: preparedFallback,
        isCancelled: abandoned,
        report: (update) => {
          if (offerOnScreen && !abandoned()) setState(update);
        },
        onConnection: (connection) => {
          rtc = connection;
        },
      });
      // Awaited only past the gate; a failure before then must not surface
      // as an unhandled rejection in the meantime.
      offerBuild.catch(() => undefined);

      setState((prevState) => ({
        ...prevState,
        status: 'awaiting_confirmation_code',
        message: t({
          en: 'Ask your receiver for the confirmation code shown on their screen.',
          es: 'Pide al receptor el código de confirmación que aparece en su pantalla.',
        }),
      }));

      expectedConfirmationCodeRef.current = expectedCode;
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let cancelPoll: ReturnType<typeof setInterval> | null = null;
          let timeout: ReturnType<typeof setTimeout> | null = null;

          const cleanup = () => {
            if (cancelPoll) clearInterval(cancelPoll);
            if (timeout) clearTimeout(timeout);
            cancelPoll = null;
            timeout = null;
            if (!superseded()) confirmationCodeAcceptRef.current = null;
          };

          timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(
              new Error(
                t({
                  en: 'Confirmation code was not entered in time. Start a new transfer.',
                  es: 'El código de confirmación no se introdujo a tiempo. Inicia una nueva transferencia.',
                }),
              ),
            );
          }, CONFIRM_CODE_ENTRY_TIMEOUT_MS);

          cancelPoll = setInterval(() => {
            if (abandoned() && !settled) {
              settled = true;
              cleanup();
              reject(new Error('Cancelled'));
            }
          }, 250);

          // Only a match calls this. A wrong code never settles the promise, so
          // a typo costs a retry rather than the transfer.
          confirmationCodeAcceptRef.current = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
          };
        });
      } finally {
        if (!superseded()) {
          expectedConfirmationCodeRef.current = null;
          confirmationCodeAcceptRef.current = null;
        }
      }

      if (abandoned()) return;

      // The typed code matched: the human vouched for the peer we locked
      // onto, so the gate opens. From here this is a Code Exchange session
      // whose codes ride the sealed channel instead of a person's hand.
      offerOnScreen = true;
      setState({
        status: 'connecting',
        message: t({
          en: 'Preparing the connection...',
          es: 'Preparando la conexión...',
        }),
        contentType,
        fileMetadata,
      });
      const offer = await offerBuild;
      if (!offer || abandoned()) return;
      void (async () => {
        const opened = await offer.channelOpened;
        if (rtc === offer.rtc) channel = opened;
      })();

      setState({
        status: 'connecting',
        message: t({
          en: 'Sending the connection offer...',
          es: 'Enviando la oferta de conexión...',
        }),
        contentType,
        fileMetadata,
      });
      const answerCode = await carryOfferForAnswer({
        client: nostr,
        secretKey: session.secretKey,
        transferId: session.transferId,
        senderPubkey: session.publicKey,
        receiverPubkey: claim.receiverPubkey,
        signalsKey,
        isCancelled: abandoned,
        offer: offer.offerBinary,
        retryMs: OFFER_RETRY_MS,
        timeoutMs: ANSWER_WAIT_TIMEOUT_MS,
      });
      if (abandoned()) return;

      // Only the locked receiver can have sealed this, and the confirmation
      // tag inside it still has to bind it to this offer before anything in
      // it is acted on.
      await completeSend({
        offer,
        answer: readAnswer(answerCode),
        content,
        metadata,
        fallback: preparedFallback,
        isCancelled: abandoned,
        report: (update) => {
          if (!abandoned()) setState(update);
        },
        answerMismatchMessage: t({
          en: "The receiver's response does not match this transfer. Start a new transfer.",
          es: 'La respuesta del receptor no corresponde a esta transferencia. Inicia una nueva transferencia.',
        }),
      });
    } catch (error) {
      if (!abandoned()) {
        setPin(null);
        setState((prevState) => ({
          ...prevState,
          status: 'error',
          message:
            error instanceof Error
              ? error.message
              : t({ en: 'Failed to send', es: 'No se pudo enviar' }),
          connectionFailed: error instanceof P2PConnectionError,
        }));
      }
    } finally {
      // These belong to whichever run is current, so only that run may clear
      // them: a superseded run doing it would release the replacement's
      // concurrency guard and drop the code its operator is about to type.
      if (!superseded()) {
        sendingRef.current = false;
        refreshPinRef.current = null;
        expectedConfirmationCodeRef.current = null;
        confirmationCodeAcceptRef.current = null;
      }
      if (releaseRef.current === cancelRelease) releaseRef.current = null;
      // Closing the rendezvous is what wipes every PAKE secret it retained.
      release();
    }
  }, []);

  // Memoize return object to prevent unnecessary re-renders in consumers
  return useMemo(
    () => ({ state, pin, send, cancel, refreshPin, submitConfirmationCode }),
    [state, pin, send, cancel, refreshPin, submitConfirmationCode],
  );
}
