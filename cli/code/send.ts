import { hangUp } from '@/lib/code-exchange/hang-up';
import {
  answersOffer,
  completeSend,
  createSenderOffer,
  readAnswer,
  type SenderFallback,
  type SendReport,
  startSenderFallback,
} from '@/lib/code-exchange/send';
import { describeSendSource } from '@/lib/code-exchange/source';
import {
  generateMutualClipboardData,
  type SignalingPayload,
} from '@/lib/code-signaling';
import { TRANSFER_EXPIRATION_MS } from '@/lib/crypto';
import type { DuplexChannel } from '@/lib/duplex-channel';
import { type Localized, t } from '@/lib/i18n';
import type { TransferSource } from '@/lib/transfer-source';
import type { WebRTCConnection } from '@/lib/webrtc';
import { onInterrupt } from '../interrupt';
import type { Presenter } from '../ui/presenter';
import { createCliHost } from './host';

/**
 * `ptransfer send --code <path>...`: Code Exchange from the terminal, the
 * counterpart of the tab's `useCodeSend` on the same engine
 * (`src/lib/code-exchange/send.ts`).
 *
 * The offer goes to standard output as one line of text — the same text the
 * tab's Copy Data gives, so a tab can paste it — and the receiver's response
 * comes back on standard input. Taking that response in is this side's
 * confirmation step, exactly as scanning or pasting it is in the tab.
 */

/** How long a cancel's word to the receiver is given to leave. */
const HANG_UP_WAIT_MS = 600;

const ANSWER_MISMATCH: Localized = {
  en: 'That response does not answer this code. Paste the response the receiver made from the code above.',
  es: 'Esa respuesta no corresponde a este código. Pega la respuesta que el receptor generó con el código de arriba.',
};

export interface CodeSendOptions {
  content: TransferSource;
  cacheDir: string;
  /** Where the offer is shown and the receiver's response comes back from. */
  presenter: Presenter;
}

export async function sendByCode(options: CodeSendOptions): Promise<number> {
  const { content, presenter } = options;
  const say = (line: string) => presenter.say(line);
  const described = describeSendSource(content);
  if ('error' in described) throw new Error(described.error);
  const { metadata } = described;

  const host = await createCliHost({
    cacheDir: options.cacheDir,
    destination: null,
  });

  // The status of the signal that stopped the command, once one has.
  let interrupted: number | null = null;
  const isCancelled = () => interrupted !== null;
  let rtc: WebRTCConnection | null = null;
  let channel: DuplexChannel | null = null;
  let fallback: SenderFallback | null = null;
  const teardown = async (cancelled: boolean) => {
    const closingRtc = rtc;
    const closingChannel = channel;
    rtc = null;
    channel = null;
    fallback?.close();
    fallback = null;
    if (!cancelled) {
      // A transfer that finished or failed has already said what happened.
      closingRtc?.close();
      return;
    }
    // A receiver mid-transfer is told why the connection is going away.
    hangUp(closingRtc, closingChannel);
    if (closingChannel) {
      await new Promise((resolve) => setTimeout(resolve, HANG_UP_WAIT_MS));
    }
  };
  const uninstall = onInterrupt((status) => {
    interrupted = status;
    return teardown(true);
  });

  let moving = false;
  const report = (update: SendReport) => {
    if (isCancelled()) return;
    if (
      update.progress &&
      (update.status === 'transferring' || update.status === 'uploading')
    ) {
      moving = true;
      presenter.progress(update.progress.current, update.progress.total);
      return;
    }
    // The relay population is still being swept behind a relayed transfer;
    // once its bytes are moving, that is background the progress replaces.
    if (moving && update.status === 'discovering_relays') return;
    presenter.status(update.message);
  };

  try {
    const prepared = startSenderFallback({
      fileSize: metadata.fileSize,
      host,
      isCancelled,
    });
    fallback = prepared;

    // While the code waits on replacements for defunct default relays, the
    // person may have it now instead: a direct connection never needs them,
    // and a relay fallback fills them in. The line interface has no key for
    // it and waits.
    let withdrawDefer: (() => void) | null = null;
    const stopOfferingDefer = () => {
      withdrawDefer?.();
      withdrawDefer = null;
    };
    const offerReport = (update: SendReport) => {
      if (!update.canDeferBackfill) stopOfferingDefer();
      else if (!withdrawDefer) {
        withdrawDefer = presenter.action(
          's',
          t({ en: 'show the code now', es: 'mostrar el código ya' }),
          () => prepared.deferBackfill(),
        );
      }
      report(update);
    };
    let offer: Awaited<ReturnType<typeof createSenderOffer>>;
    try {
      offer = await createSenderOffer({
        metadata,
        host,
        fallback: prepared,
        isCancelled,
        report: offerReport,
        onConnection: (connection) => {
          rtc = connection;
        },
      });
    } finally {
      stopOfferingDefer();
    }
    if (!offer) return interrupted ?? 1;
    void (async () => {
      const opened = await offer.channelOpened;
      if (rtc === offer.rtc) channel = opened;
    })();
    if (offer.fallback.kind === 'none') {
      say(
        t({
          en: 'This transfer needs a direct connection because relay fallback is unavailable.',
          es: 'Esta transferencia necesita una conexión directa porque el respaldo por relays no está disponible.',
        }),
      );
    }

    say('');
    say(
      t({
        en: 'Give the receiver this code:',
        es: 'Dale al receptor este código:',
      }),
    );
    say('');
    presenter.hand(generateMutualClipboardData(offer.offerBinary));
    say('');

    // The response is judged by the session it answers, which ends an hour
    // after the offer was made.
    const expiresIn = offer.createdAt + TRANSFER_EXPIRATION_MS - Date.now();
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      expiry = setTimeout(
        () =>
          reject(
            new Error(
              t({
                en: 'Session expired. Send again for a new code.',
                es: 'La sesión caducó. Vuelve a enviar para obtener un código nuevo.',
              }),
            ),
          ),
        expiresIn,
      );
    });
    let answer: SignalingPayload;
    try {
      answer = await Promise.race([
        presenter.readCode(
          t({
            en: "Paste the receiver's response: ",
            es: 'Pega la respuesta del receptor: ',
          }),
          async (container) => {
            const parsed = readAnswer(container);
            if (!(await answersOffer(offer, parsed))) {
              throw new Error(t(ANSWER_MISMATCH));
            }
            return parsed;
          },
        ),
        expired,
      ]);
    } finally {
      clearTimeout(expiry);
    }

    await completeSend({
      offer,
      answer,
      content,
      metadata,
      fallback,
      isCancelled,
      report,
      answerMismatchMessage: t(ANSWER_MISMATCH),
    });
    presenter.done();
    if (isCancelled()) return interrupted ?? 1;
    say(t({ en: `Sent ${content.name}`, es: `Enviado ${content.name}` }));
    return 0;
  } catch (error) {
    presenter.done();
    if (interrupted !== null) return interrupted;
    throw error;
  } finally {
    uninstall();
    await teardown(false);
  }
}
