import { MAX_MESSAGE_SIZE } from '@/lib/crypto';
import { formatFileSize } from '@/lib/file-utils';
import { t } from '@/lib/i18n';
import type { TransferMetadata } from '@/lib/nostr';
import type { TransferSource } from '@/lib/transfer-source';

/**
 * What an offer says about `content`, or why it cannot be offered at all.
 *
 * The same checks whichever way the offer travels, since it is the same
 * offer: a name, a finite size within the direct path's limit, and a single
 * file that is not empty.
 */
export function describeSendSource(
  content: TransferSource,
): { metadata: TransferMetadata } | { error: string } {
  const fileName = (content.name || '').trim();
  if (!fileName)
    return {
      error: t({
        en: 'Missing file name',
        es: 'Falta el nombre del archivo',
      }),
    };

  const fileSize = content.size ?? content.estimatedSize;
  if (
    !Number.isFinite(fileSize) ||
    fileSize < 0 ||
    !Number.isFinite(content.estimatedSize) ||
    content.estimatedSize < 0
  ) {
    return {
      error: t({
        en: 'Invalid file size',
        es: 'Tamaño de archivo no válido',
      }),
    };
  }

  if (content.size !== null && fileSize <= 0) {
    return { error: t({ en: 'File is empty', es: 'El archivo está vacío' }) };
  }

  if (fileSize > MAX_MESSAGE_SIZE || content.estimatedSize > MAX_MESSAGE_SIZE) {
    const limit = formatFileSize(MAX_MESSAGE_SIZE);
    return {
      error: t({
        en: `File exceeds ${limit} limit`,
        es: `El archivo supera el límite de ${limit}`,
      }),
    };
  }

  return {
    metadata: {
      contentType: 'file',
      fileName,
      fileSize,
      mimeType: content.type || 'application/octet-stream',
    },
  };
}
