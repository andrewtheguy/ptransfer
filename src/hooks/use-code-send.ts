import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import type { SignalingPayload } from '@/lib/code-signaling';
import { TRANSFER_EXPIRATION_MS } from '@/lib/crypto';
import type { DuplexChannel } from '@/lib/duplex-channel';
import { P2PConnectionError } from '@/lib/errors';
import { t } from '@/lib/i18n';
import type { NostrFileTransferStats } from '@/lib/nostr-file/stats';
import type { TransferSource } from '@/lib/transfer-source';
import type { WebRTCConnection } from '@/lib/webrtc';

// Extended transfer status for Code Exchange
export type CodeTransferStatus =
  | 'idle'
  | 'generating_offer'
  | 'showing_offer'
  | 'waiting_for_answer'
  | 'connecting'
  | 'transferring'
  // Relay fallback after a failed direct connection: hashing the file,
  // finding storage relays, uploading pieces as the receiver fetches them.
  | 'preparing'
  | 'discovering_relays'
  | 'uploading'
  | 'complete'
  | 'error';

// Base properties for Code Exchange transfer state
interface CodeTransferStateBase {
  progress?: {
    current: number;
    total: number;
  };
  contentType?: 'file';
  fileMetadata?: {
    fileName: string;
    fileSize: number;
    mimeType: string;
  };
  useWebRTC?: boolean;
  currentRelays?: string[];
  totalRelays?: number;
  offerData?: Uint8Array; // Binary data for QR code
  // Set on an error state when a direct P2P connection could not be established;
  // drives the offline-QR fallback suggestion in the UI.
  connectionFailed?: boolean;
  /** Relay fallback: running totals for the relay transfer. */
  stats?: NostrFileTransferStats;
  /**
   * The code is waiting on replacements for defunct default relays and can
   * be shown without them (`deferBackfill`).
   */
  canDeferBackfill?: boolean;
}

// Error state has required message
interface CodeTransferStateError extends CodeTransferStateBase {
  status: 'error';
  message: string;
}

// All other states have optional message
interface CodeTransferStateOther extends CodeTransferStateBase {
  status: Exclude<CodeTransferStatus, 'error'>;
  message?: string;
}

// Discriminated union for Code Exchange transfer state
export type CodeTransferState = CodeTransferStateError | CodeTransferStateOther;

export interface UseCodeSendReturn {
  state: CodeTransferState;
  send: (content: TransferSource) => Promise<void>;
  submitAnswer: (answerData: Uint8Array) => void;
  /**
   * Show the code now rather than wait for replacements for defunct default
   * relays; a relay fallback fills them in later.
   */
  deferBackfill: () => void;
  cancel: () => void;
}

export function useCodeSend(): UseCodeSendReturn {
  const [state, setState] = useState<CodeTransferState>({ status: 'idle' });

  const rtcRef = useRef<WebRTCConnection | null>(null);
  // The data channel once it opens, so a cancel can tell the receiver.
  const channelRef = useRef<DuplexChannel | null>(null);
  const cancelledRef = useRef(false);
  const sendingRef = useRef(false);
  const expirationTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  // Resolve function for answer submission
  const answerResolverRef = useRef<
    ((payload: SignalingPayload) => void) | null
  >(null);
  const answerRejectRef = useRef<((error: Error) => void) | null>(null);

  // The fallback prepared behind the exchange: the relays the offer names
  // and, if the direct connection fails, what carries the file.
  const fallbackRef = useRef<SenderFallback | null>(null);

  const teardownFallback = useCallback(() => {
    fallbackRef.current?.close();
    fallbackRef.current = null;
  }, []);

  const clearExpirationTimeout = useCallback(() => {
    if (expirationTimeoutRef.current) {
      clearTimeout(expirationTimeoutRef.current);
      expirationTimeoutRef.current = null;
    }
  }, []);

  const closeConnection = useCallback(() => {
    rtcRef.current?.close();
    rtcRef.current = null;
    channelRef.current = null;
  }, []);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    sendingRef.current = false;
    clearExpirationTimeout();
    teardownFallback();
    answerResolverRef.current = null;
    answerRejectRef.current = null;
    // A receiver mid-transfer is told why the connection is going away.
    hangUp(rtcRef.current, channelRef.current);
    rtcRef.current = null;
    channelRef.current = null;
    setState({ status: 'idle' });
  }, [clearExpirationTimeout, teardownFallback]);

  useEffect(() => () => cancel(), [cancel]);

  // The scanned or pasted answer lands here; the sender's explicit action is
  // the only way an answer ever enters the flow.
  const submitAnswer = useCallback((answerBinary: Uint8Array) => {
    if (!answerResolverRef.current) return;
    try {
      answerResolverRef.current(readAnswer(answerBinary));
    } catch (error) {
      answerRejectRef.current?.(
        error instanceof Error
          ? error
          : new Error(t({ en: 'Invalid response', es: 'Respuesta no válida' })),
      );
    }
    answerResolverRef.current = null;
  }, []);

  const send = useCallback(
    async (content: TransferSource) => {
      // Guard against concurrent invocations
      if (sendingRef.current) return;
      sendingRef.current = true;
      cancelledRef.current = false;
      const isCancelled = () => cancelledRef.current;
      // Decides both halves of the fallback at once, and nothing else: the
      // exchange, the direct attempt and the code itself are the same either
      // way. Read once here so no branch below can disagree with the offer.

      try {
        const described = describeSendSource(content);
        if ('error' in described) {
          setState({ status: 'error', message: described.error });
          return;
        }
        const { metadata } = described;
        const { fileName, fileSize, mimeType } = metadata;

        teardownFallback();
        const fallback = startSenderFallback({
          host: BROWSER_EXCHANGE_HOST,
          isCancelled,
        });
        fallbackRef.current = fallback;

        clearExpirationTimeout();
        expirationTimeoutRef.current = setTimeout(() => {
          if (!cancelledRef.current && sendingRef.current) {
            cancelledRef.current = true;
            setState({
              status: 'error',
              message: t({
                en: 'Session expired. Please try again.',
                es: 'La sesión ha caducado. Inténtalo de nuevo.',
              }),
            });
            answerRejectRef.current?.(
              new Error(
                t({
                  en: 'Session expired. Please try again.',
                  es: 'La sesión ha caducado. Inténtalo de nuevo.',
                }),
              ),
            );
            answerResolverRef.current = null;
            teardownFallback();
            closeConnection();
          }
        }, TRANSFER_EXPIRATION_MS);

        const report = (update: Parameters<typeof setState>[0]) => {
          if (!cancelledRef.current) setState(update);
        };

        const offer = await createSenderOffer({
          metadata,
          host: BROWSER_EXCHANGE_HOST,
          fallback,
          isCancelled,
          report,
          onConnection: (rtc) => {
            rtcRef.current = rtc;
          },
        });
        if (!offer || cancelledRef.current) return;
        void (async () => {
          const channel = await offer.channelOpened;
          if (rtcRef.current === offer.rtc) channelRef.current = channel;
        })();

        // Show offer and wait for answer
        setState({
          status: 'showing_offer',
          message: t({
            en: 'Show this to receiver, then scan/paste their response',
            es: 'Muestra esto al receptor y luego escanea o pega su respuesta',
          }),
          offerData: offer.offerBinary,
          contentType: 'file',
          fileMetadata: { fileName, fileSize, mimeType },
        });

        const answer = await new Promise<SignalingPayload>(
          (resolve, reject) => {
            const checkInterval = setInterval(() => {
              if (cancelledRef.current) {
                clearInterval(checkInterval);
                reject(new Error('Cancelled'));
              }
            }, 500);
            answerResolverRef.current = (payload) => {
              clearInterval(checkInterval);
              resolve(payload);
            };
            answerRejectRef.current = (error) => {
              clearInterval(checkInterval);
              reject(error);
            };
          },
        );
        if (cancelledRef.current) return;

        // The answer is in hand. The fallback stays up so its background
        // sweep runs on behind the P2P transfer, as it does behind a relayed
        // one; the final teardown ends it.
        await completeSend({
          offer,
          answer,
          content,
          metadata,
          fallback,
          isCancelled,
          report,
          answerMismatchMessage: t({
            en: 'Response does not match this transfer. Make sure you scanned the response to this code, then try again.',
            es: 'La respuesta no corresponde a esta transferencia. Asegúrate de haber escaneado la respuesta a este código e inténtalo de nuevo.',
          }),
        });
      } catch (error) {
        if (!cancelledRef.current) {
          setState({
            status: 'error',
            message:
              error instanceof Error
                ? error.message
                : t({ en: 'Failed to send', es: 'No se pudo enviar' }),
            connectionFailed: error instanceof P2PConnectionError,
          });
        }
      } finally {
        clearExpirationTimeout();
        teardownFallback();
        sendingRef.current = false;
        answerResolverRef.current = null;
        answerRejectRef.current = null;
        closeConnection();
      }
    },
    [clearExpirationTimeout, teardownFallback, closeConnection],
  );

  const deferBackfill = useCallback(() => {
    fallbackRef.current?.deferBackfill();
  }, []);

  // Memoize return object to prevent unnecessary re-renders in consumers
  return useMemo(
    () => ({ state, send, submitAnswer, deferBackfill, cancel }),
    [state, send, submitAnswer, deferBackfill, cancel],
  );
}
