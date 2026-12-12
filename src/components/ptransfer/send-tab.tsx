import {
  ArrowLeftRight,
  ChevronRight,
  FileUp,
  FolderUp,
  Info,
  KeyRound,
  Send,
  Shield,
  Upload,
  X,
} from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { TransferMode } from '@/contexts/send-context';
import { useSend } from '@/contexts/send-context';
import { useLocaleNavigate, useT } from '@/i18n/locale-context';
import { MAX_MESSAGE_SIZE } from '@/lib/crypto';
import { formatFileSize } from '@/lib/file-utils';
import {
  projectedWireBytesFor,
  supportsFolderSelection,
} from '@/lib/picked-files';
import { DEFAULT_TOR_BRIDGE, type TorBridge } from '@/lib/tor/bridge';
import {
  TOR_MAX_TRANSFER_BYTES,
  TOR_MAX_WIRE_BYTES,
  TOR_SUGGESTED_MAX_BYTES,
} from '@/lib/tor/transfer';
import { TorBridgeChoice } from './tor-bridge-choice';

// Extend input element to include webkitdirectory attribute
declare module 'react' {
  interface InputHTMLAttributes<T = HTMLInputElement> {
    webkitdirectory?: T extends HTMLInputElement ? string : never;
    directory?: T extends HTMLInputElement ? string : never;
  }
}

// Files picked via folder selection carry a webkitRelativePath whose first
// segment is the selected folder; loose files have an empty path.
function topFolderOf(file: File): string {
  return file.webkitRelativePath ? file.webkitRelativePath.split('/')[0] : '';
}

function selectionKey(file: File): string {
  return `${file.webkitRelativePath || file.name}-${file.size}`;
}

type DisplayEntry =
  | { kind: 'file'; file: File }
  | { kind: 'folder'; name: string; fileCount: number; size: number };

export function SendTab() {
  const t = useT();
  const navigate = useLocaleNavigate();
  const { setConfig } = useSend();

  const [transferMode, setTransferMode] = useState<TransferMode>('code');
  const [torBridge, setTorBridge] = useState<TorBridge>(DEFAULT_TOR_BRIDGE);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);

  const totalSize = selectedFiles.reduce((sum, f) => sum + f.size, 0);
  const usesTorTransport = transferMode === 'tor';
  const sizeLimit = usesTorTransport
    ? TOR_MAX_TRANSFER_BYTES
    : MAX_MESSAGE_SIZE;
  const isOverLimit = totalSize > sizeLimit;
  // Well under that ceiling, a Tor transfer is worth a word about — not
  // because it will be slow, but because it might be. Advice either way: the
  // send button does not care.
  const isLargeForTor =
    transferMode === 'tor' &&
    !isOverLimit &&
    totalSize > TOR_SUGGESTED_MAX_BYTES;
  // Anything beyond a single loose file is zipped; folder selections always
  // zip so their structure is preserved.
  const willZip =
    selectedFiles.length > 1 ||
    (selectedFiles.length === 1 && !!selectedFiles[0].webkitRelativePath);
  // A ZIP's headers and entry paths are wire bytes no file size accounts for,
  // and the ceiling the two peers enforce is a fixed constant — so a selection
  // of many tiny files has to be caught here rather than mid-transfer.
  const overWireLimit =
    usesTorTransport &&
    !isOverLimit &&
    projectedWireBytesFor(selectedFiles, willZip) > TOR_MAX_WIRE_BYTES;
  const canSend = selectedFiles.length > 0 && !isOverLimit && !overWireLimit;

  // Collapse folder selections into one row per top-level folder; loose files
  // stay individual rows. Order follows first appearance in the selection.
  const displayEntries = useMemo<DisplayEntry[]>(() => {
    const entries: DisplayEntry[] = [];
    const folderIndex = new Map<string, number>();
    for (const file of selectedFiles) {
      const folder = topFolderOf(file);
      if (!folder) {
        entries.push({ kind: 'file', file });
        continue;
      }
      const index = folderIndex.get(folder);
      if (index === undefined) {
        folderIndex.set(folder, entries.length);
        entries.push({
          kind: 'folder',
          name: folder,
          fileCount: 1,
          size: file.size,
        });
      } else {
        const entry = entries[index] as Extract<
          DisplayEntry,
          { kind: 'folder' }
        >;
        entry.fileCount++;
        entry.size += file.size;
      }
    }
    return entries;
  }, [selectedFiles]);

  const pinModeDescription = t({
    en: 'If you can’t scan or copy and paste codes both ways, read out a short PIN and enter the recipient’s confirmation code. Both devices need internet so relays can carry the encrypted codes for you. The file transfers just as it does with Code Exchange.',
    es: 'Si no puedes escanear o copiar y pegar códigos en ambos sentidos, dicta un PIN corto e introduce el código de confirmación del receptor. Ambos dispositivos necesitan internet para que los relays transmitan los códigos cifrados por ti. El archivo se transfiere igual que en el Intercambio por código.',
  });
  const pinModeHowItWorksDescription = t({
    en: "The handshake travels through relays and is authenticated by a SPAKE2 exchange driven by your PIN. Once you type the receiver's confirmation code, it carries a Code Exchange offer and answer sealed under that exchange, so if direct WebRTC fails, an eligible encrypted file up to 100 MiB can use the same automatic Nostr relay fallback. Relays can see routing metadata, but they receive neither plaintext file contents nor the content key. Needs internet on both sides.",
    es: 'La negociación viaja por relays y se autentica con un intercambio SPAKE2 basado en tu PIN. Cuando escribes el código de confirmación del receptor, lleva una oferta y una respuesta del Intercambio por código selladas bajo ese intercambio, así que si falla el WebRTC directo, un archivo cifrado apto de hasta 100 MiB puede usar el mismo respaldo automático por relays de Nostr. Los relays pueden ver metadatos de enrutamiento, pero no reciben ni el contenido del archivo en claro ni la clave del contenido. Requiere internet en ambos lados.',
  });
  const codeModeDescription = t({
    en: 'Share your code and get the recipient’s reply by scanning QR codes or copying and pasting. No relay handles the codes. If a direct connection fails, Nostr relays can carry eligible encrypted files up to 100 MiB.',
    es: 'Comparte tu código y recibe la respuesta escaneando códigos QR o copiando y pegando. Ningún relay interviene en el intercambio de códigos. Si falla la conexión directa, los relays de Nostr pueden transportar archivos cifrados aptos de hasta 100 MiB.',
  });
  const torModeDescription = t({
    en: 'Carry a `.onion` address and a one-time password. Your browser tab publishes a Tor hidden service and the file travels inside Tor — no pTransfer relay and no direct connection between the two networks. Tor infrastructure sees only its slice of transport metadata, not file plaintext or the content key; the descriptor remains retrievable by anyone holding the address until it expires. Slower, capped at 100 MiB, and best kept small — a circuit is slow and there is no resume.',
    es: 'Lleva una dirección `.onion` y una contraseña de un solo uso. La pestaña del navegador publica un servicio oculto de Tor y el archivo viaja dentro de Tor: sin relay de pTransfer y sin conexión directa entre las dos redes. La infraestructura de Tor solo ve su parte de los metadatos de transporte, no el archivo en claro ni la clave del contenido; el descriptor sigue disponible para cualquiera que tenga la dirección hasta que caduca. Más lento, limitado a 100 MiB y mejor para archivos pequeños: un circuito es lento y no se puede reanudar.',
  });
  const torModeHowItWorksDescription = t({
    en: 'This tab generates the service identity, establishes its own introduction points and publishes a signed descriptor, then answers the stream the receiver opens. The address authenticates the service; the password authenticates the receiver through the same SPAKE2 exchange PIN mode uses, and the file is encrypted again inside the circuit. Bootstrapping Tor in a browser takes a while on a first run, and the receiver can be this app or ptransfer on the command line.',
    es: 'Esta pestaña genera la identidad del servicio, establece sus propios puntos de introducción y publica un descriptor firmado; después responde al flujo que abre el receptor. La dirección autentica el servicio; la contraseña autentica al receptor mediante el mismo intercambio SPAKE2 que usa el modo PIN, y el archivo se cifra de nuevo dentro del circuito. Iniciar Tor en un navegador tarda un rato la primera vez, y el receptor puede ser esta aplicación o ptransfer en la línea de comandos.',
  });
  const codeModeHowItWorksDescription = t({
    en: 'The code is obfuscated, not encrypted, so hand it only to the intended recipient; it authenticates the ECDH exchange. The reply only enters your page when you scan or paste it yourself. With internet, STUN helps find a direct route. Without internet, devices can connect on the same LAN. If no direct route exists and the code named usable relays, public Nostr relays can carry an encrypted file up to 100 MiB; this fallback remains best-effort.',
    es: 'El código está ofuscado, no cifrado, así que dáselo solo al receptor previsto; autentica el intercambio ECDH. La respuesta solo entra en tu página cuando tú mismo la escaneas o la pegas. Con internet, STUN ayuda a encontrar una ruta directa. Sin internet, los dispositivos pueden conectarse en la misma red local. Si no hay ruta directa y el código indicaba relays utilizables, los relays públicos de Nostr pueden llevar un archivo cifrado de hasta 100 MiB; este respaldo funciona sin garantías.',
  });

  const handleSend = () => {
    // Set context with all the configuration
    setConfig({
      selectedFiles,
      transferMode,
      torBridge,
    });
    // Navigate to transfer page
    navigate('/send/transfer');
  };

  const addFiles = useCallback((files: File[]) => {
    if (files.length > 0) {
      // Add to existing files, avoiding duplicates by path+size
      setSelectedFiles((prev) => {
        const existingKeys = new Set(prev.map(selectionKey));
        const uniqueNew = files.filter(
          (f) => !existingKeys.has(selectionKey(f)),
        );
        return [...prev, ...uniqueNew];
      });
    }
  }, []);

  const removeFile = useCallback((file: File) => {
    setSelectedFiles((prev) => prev.filter((f) => f !== file));
  }, []);

  const removeFolder = useCallback((folder: string) => {
    setSelectedFiles((prev) => prev.filter((f) => topFolderOf(f) !== folder));
  }, []);

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // Convert FileList to array BEFORE resetting input (FileList is a live reference)
    const files = e.target.files ? Array.from(e.target.files) : [];
    addFiles(files);
    // Reset input so same file can be added again if removed
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFolderInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    addFiles(files);
    // Reset input so the same folder can be added again if removed
    if (folderInputRef.current) folderInputRef.current.value = '';
  };

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounterRef.current = 0;
      setIsDragging(false);
      addFiles(Array.from(e.dataTransfer.files));
    },
    [addFiles],
  );

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current++;
    if (dragCounterRef.current === 1) {
      setIsDragging(true);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current--;
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  }, []);

  return (
    <div className="space-y-4 pt-4">
      <div className="space-y-2">
        {selectedFiles.length > 0 ? (
          <div className="space-y-2">
            {/* Selection list: loose files and folders mixed */}
            <div className="max-h-[160px] overflow-y-auto space-y-1 border rounded-lg p-2">
              {displayEntries.map((entry) =>
                entry.kind === 'file' ? (
                  <div
                    key={selectionKey(entry.file)}
                    className="flex items-center gap-2 py-1 px-2 rounded hover:bg-muted/50 group"
                  >
                    <FileUp className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                    <span className="flex-1 truncate text-sm">
                      {entry.file.name}
                    </span>
                    <span className="text-xs text-muted-foreground flex-shrink-0">
                      {formatFileSize(entry.file.size)}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 w-6 p-0 opacity-0 group-hover:opacity-100 transition-opacity"
                      onClick={() => removeFile(entry.file)}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  </div>
                ) : (
                  <div
                    key={`folder-${entry.name}`}
                    className="flex items-center gap-2 py-1 px-2 rounded hover:bg-muted/50 group"
                  >
                    <FolderUp className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                    <span className="flex-1 truncate text-sm">
                      {entry.name}
                    </span>
                    <span className="text-xs text-muted-foreground flex-shrink-0">
                      {t({
                        en: `${entry.fileCount} file${entry.fileCount !== 1 ? 's' : ''}`,
                        es: `${entry.fileCount} ${entry.fileCount !== 1 ? 'archivos' : 'archivo'}`,
                      })}{' '}
                      &bull; {formatFileSize(entry.size)}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 w-6 p-0 opacity-0 group-hover:opacity-100 transition-opacity"
                      onClick={() => removeFolder(entry.name)}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  </div>
                ),
              )}
            </div>
            {/* Summary and add more */}
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="text-muted-foreground">
                {t({
                  en: `${selectedFiles.length} file${selectedFiles.length !== 1 ? 's' : ''}`,
                  es: `${selectedFiles.length} ${selectedFiles.length !== 1 ? 'archivos' : 'archivo'}`,
                })}{' '}
                • {formatFileSize(totalSize)}
                {willZip &&
                  t({
                    en: ' • Will be packaged as a ZIP archive',
                    es: ' • Se empaquetará como un archivo ZIP',
                  })}
              </span>
              <div className="flex gap-2 flex-shrink-0">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileUp className="h-3.5 w-3.5 mr-1" />
                  {t({ en: 'Add files', es: 'Añadir archivos' })}
                </Button>
                {supportsFolderSelection && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => folderInputRef.current?.click()}
                  >
                    <FolderUp className="h-3.5 w-3.5 mr-1" />
                    {t({ en: 'Add folder', es: 'Añadir carpeta' })}
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              onDrop={handleDrop}
              onDragEnter={handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              className={`
                    w-full min-h-[200px] border-2 border-dashed rounded-lg
                    flex flex-col items-center justify-center gap-3
                    cursor-pointer transition-colors
                    ${isDragging ? 'border-primary bg-primary/5' : 'border-muted-foreground/25 hover:border-muted-foreground/50'}
                  `}
            >
              <Upload className="h-10 w-10 text-muted-foreground" />
              <div className="text-center">
                <p className="font-medium">
                  {t({
                    en: 'Drop files here or click to select',
                    es: 'Suelta archivos aquí o haz clic para elegirlos',
                  })}
                </p>
                <p className="text-sm text-muted-foreground">
                  {t({
                    en: `Multiple files will be packaged as a ZIP archive • Max size: ${formatFileSize(sizeLimit)}`,
                    es: `Varios archivos se empaquetarán como un archivo ZIP • Tamaño máximo: ${formatFileSize(sizeLimit)}`,
                  })}
                </p>
              </div>
            </button>
            {supportsFolderSelection && (
              <Button
                variant="outline"
                className="w-full"
                onClick={() => folderInputRef.current?.click()}
              >
                <FolderUp className="h-4 w-4 mr-2" />
                {t({ en: 'Select a folder', es: 'Elegir una carpeta' })}
              </Button>
            )}
          </div>
        )}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={handleFileInputChange}
          className="hidden"
        />
        <input
          ref={folderInputRef}
          type="file"
          onChange={handleFolderInputChange}
          className="hidden"
          webkitdirectory=""
          directory=""
        />
        {isOverLimit && (
          <p className="text-xs text-destructive">
            {usesTorTransport
              ? t({
                  en: `Total size exceeds the ${formatFileSize(sizeLimit)} limit of the Tor transport`,
                  es: `El tamaño total supera el límite de ${formatFileSize(sizeLimit)} del transporte por Tor`,
                })
              : t({
                  en: `Total size exceeds the ${formatFileSize(sizeLimit)} limit`,
                  es: `El tamaño total supera el límite de ${formatFileSize(sizeLimit)}`,
                })}
          </p>
        )}
        {overWireLimit && (
          <p className="text-xs text-destructive">
            {t({
              en: `These ${selectedFiles.length} files need more than ${formatFileSize(TOR_MAX_WIRE_BYTES)} on the wire once archive headers are counted. Send fewer files, or zip them yourself first.`,
              es: `Estos ${selectedFiles.length} archivos ocupan más de ${formatFileSize(TOR_MAX_WIRE_BYTES)} en la transmisión al contar las cabeceras del archivo comprimido. Envía menos archivos o comprímelos tú mismo antes.`,
            })}
          </p>
        )}
        {isLargeForTor && (
          <p className="text-xs text-amber-600">
            {t({
              en: `Over ${formatFileSize(TOR_SUGGESTED_MAX_BYTES)} through a Tor circuit. Speed depends on the relays you get — this may be quick or may crawl, and a transfer that drops starts over. Send it anyway if that trade is fine.`,
              es: `Más de ${formatFileSize(TOR_SUGGESTED_MAX_BYTES)} por un circuito de Tor. La velocidad depende de los relays que te toquen: puede ir rápido o muy lento, y una transferencia que se corta empieza de nuevo. Envíalo de todos modos si te parece bien.`,
            })}
          </p>
        )}
      </div>

      {/* Transfer mode selector */}
      <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
        <div className="space-y-1">
          <p className="text-sm font-medium">
            {t({ en: 'Transfer mode', es: 'Modo de transferencia' })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t({
              en: 'You hand something to the receiver either way. The modes differ in what you carry.',
              es: 'En cualquier caso le pasas algo al receptor. Los modos se diferencian en lo que llevas.',
            })}
          </p>
        </div>
        <RadioGroup
          value={transferMode}
          onValueChange={(value) => setTransferMode(value as TransferMode)}
          className="gap-2"
        >
          <label
            htmlFor="send-mode-code"
            className={`flex cursor-pointer items-start gap-3 rounded-md border p-3 transition-colors ${
              transferMode === 'code'
                ? 'border-primary bg-primary/5'
                : 'border-border hover:bg-muted/60'
            }`}
          >
            <RadioGroupItem
              id="send-mode-code"
              value="code"
              className="mt-0.5"
            />
            <div className="space-y-1">
              <span className="flex items-center gap-2 text-sm font-medium">
                <ArrowLeftRight className="h-4 w-4" />
                {t({
                  en: 'Code Exchange (recommended)',
                  es: 'Intercambio por código (recomendado)',
                })}
              </span>
              <p className="text-xs text-muted-foreground">
                {codeModeDescription}
              </p>
            </div>
          </label>

          <label
            htmlFor="send-mode-pin"
            className={`flex cursor-pointer items-start gap-3 rounded-md border p-3 transition-colors ${
              transferMode === 'pin'
                ? 'border-primary bg-primary/5'
                : 'border-border hover:bg-muted/60'
            }`}
          >
            <RadioGroupItem id="send-mode-pin" value="pin" className="mt-0.5" />
            <div className="space-y-1">
              <span className="flex items-center gap-2 text-sm font-medium">
                <KeyRound className="h-4 w-4" />
                {t({ en: 'PIN Exchange', es: 'Intercambio por PIN' })}
              </span>
              <p className="text-xs text-muted-foreground">
                {pinModeDescription}
              </p>
            </div>
          </label>

          <label
            htmlFor="send-mode-tor"
            className={`flex cursor-pointer items-start gap-3 rounded-md border p-3 transition-colors ${
              transferMode === 'tor'
                ? 'border-primary bg-primary/5'
                : 'border-border hover:bg-muted/60'
            }`}
          >
            <RadioGroupItem id="send-mode-tor" value="tor" className="mt-0.5" />
            <div className="space-y-1">
              <span className="flex items-center gap-2 text-sm font-medium">
                <Shield className="h-4 w-4" />
                {t({ en: 'Tor Onion Service', es: 'Servicio onion de Tor' })}
                <span className="rounded-full border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                  {t({ en: 'Experimental', es: 'Experimental' })}
                </span>
              </span>
              <p className="text-xs text-muted-foreground">
                {torModeDescription}
              </p>
            </div>
          </label>
        </RadioGroup>

        {transferMode === 'tor' && (
          <div className="space-y-2 rounded-md border bg-background/60 p-3">
            <div className="space-y-1">
              <p className="text-sm font-medium">
                {t({
                  en: 'How this tab reaches Tor',
                  es: 'Cómo llega esta pestaña a Tor',
                })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t({
                  en: 'Every circuit starts at a Snowflake bridge, which is also how the tab reaches the network at all.',
                  es: 'Cada circuito empieza en un puente Snowflake, que es también la forma en que la pestaña llega a la red.',
                })}
              </p>
            </div>
            <TorBridgeChoice
              value={torBridge}
              onChange={setTorBridge}
              idPrefix="send-tor-bridge"
            />
          </div>
        )}
      </div>

      {/* How it works info box */}
      <div className="rounded-lg bg-gradient-to-br from-primary/5 to-accent/5 border border-primary/10 p-4">
        <div className="flex items-start gap-3">
          <div className="rounded-full bg-primary/10 p-2">
            <Info className="h-4 w-4 text-primary" />
          </div>
          <div className="text-sm">
            <p className="font-medium mb-1">
              {t({ en: 'How it works', es: 'Cómo funciona' })}
            </p>
            <p className="text-muted-foreground">
              {transferMode === 'pin' && (
                <>
                  {t({
                    en: 'Show the recipient your PIN — as a QR code they scan, or read out — so they can connect and decrypt your files.',
                    es: 'Muestra tu PIN al receptor (como un código QR que escanea, o en voz alta) para que pueda conectarse y descifrar tus archivos.',
                  })}
                  <br />
                  {pinModeHowItWorksDescription}
                </>
              )}
              {transferMode === 'code' && (
                <>
                  {t({
                    en: 'Hand your recipient the connection code — by QR code or copy/paste — to establish the transfer session.',
                    es: 'Pasa al receptor el código de conexión (por código QR o copiando y pegando) para establecer la sesión de transferencia.',
                  })}
                  <br />
                  {codeModeHowItWorksDescription}
                </>
              )}
              {transferMode === 'tor' && (
                <>
                  {t({
                    en: 'Give the recipient the onion address and the one-time password this tab shows, over any trusted channel.',
                    es: 'Da al receptor la dirección onion y la contraseña de un solo uso que muestra esta pestaña, por cualquier canal de confianza.',
                  })}
                  <br />
                  {torModeHowItWorksDescription}
                </>
              )}
            </p>
          </div>
        </div>
      </div>

      <Button onClick={handleSend} disabled={!canSend} className="w-full">
        <Send className="mr-2 h-4 w-4" />
        {transferMode === 'code' &&
          t({
            en: 'Start Code Exchange',
            es: 'Iniciar Intercambio por código',
          })}
        {transferMode === 'pin' &&
          t({ en: 'Start PIN Exchange', es: 'Iniciar Intercambio por PIN' })}
        {transferMode === 'tor' &&
          t({ en: 'Publish Onion Service', es: 'Publicar servicio onion' })}
        <ChevronRight className="ml-1 h-3 w-3" />
      </Button>
    </div>
  );
}
