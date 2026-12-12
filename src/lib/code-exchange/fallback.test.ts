import { expect, it, vi } from 'vitest';
import { SLOW_TRANSPORT_MAX_BYTES } from '@/lib/crypto';
import { fitsRelayLimit } from './relay-source';
import { startSenderFallback } from './send';

it('keeps files above the relay cap direct-only without probing relays', async () => {
  expect(fitsRelayLimit(SLOW_TRANSPORT_MAX_BYTES)).toBe(true);
  const relayStorage = vi.fn();
  const fallback = startSenderFallback({
    fileSize: SLOW_TRANSPORT_MAX_BYTES + 1,
    host: { createSink: vi.fn(), peerConnection: vi.fn(), relayStorage },
    isCancelled: () => false,
  });
  expect(await fallback.settled).toEqual({ kind: 'none' });
  expect(fallback.pool).toBeNull();
  expect(fallback.resolvePhase()).toBeNull();
  expect(relayStorage).not.toHaveBeenCalled();
  fallback.close();
});
