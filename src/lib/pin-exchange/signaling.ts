import { t } from '@/lib/i18n';
import {
  createNostrClient,
  DEFAULT_RELAYS,
  type NostrClient,
} from '@/lib/nostr';

export interface PinSignalingOptions {
  isCancelled: () => boolean;
  report: (message: string) => void;
}

/**
 * Open the signaling client for PIN Exchange, connected and ready to
 * publish. Null once the caller has cancelled.
 */
export async function openPinSignaling(
  options: PinSignalingOptions,
): Promise<NostrClient | null> {
  const { isCancelled, report } = options;
  report(
    t({
      en: 'Connecting to relays...',
      es: 'Conectando con los relays...',
    }),
  );
  const client = createNostrClient([...DEFAULT_RELAYS]);
  try {
    await client.waitForConnection();
    if (isCancelled()) {
      client.close();
      return null;
    }
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}
