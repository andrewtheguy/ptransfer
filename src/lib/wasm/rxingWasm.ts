import initRxingWasm, {
  type ReadOptions,
  read_qr_codes_rgba,
} from '@andrewtheguy/rxing-wasm';
import rxingWasmUrl from '@andrewtheguy/rxing-wasm/rxing_wasm_bg.wasm?url';

export type { ReadOptions };

const MAX_SYMBOLS = 10;

let wasmInitialized = false;
let wasmInitPromise: Promise<void> | null = null;

export async function ensureRxingWasmInit(): Promise<void> {
  if (wasmInitialized) return;

  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      try {
        await initRxingWasm({ module_or_path: rxingWasmUrl });
        wasmInitialized = true;
      } catch (error) {
        wasmInitPromise = null;
        throw error;
      }
    })();
  }

  await wasmInitPromise;
}

export async function readQrCodesFromImageData(
  imageData: ImageData,
  options: ReadOptions = {},
): Promise<Uint8Array[]> {
  await ensureRxingWasmInit();

  return read_qr_codes_rgba(imageData.data, imageData.width, imageData.height, {
    max_symbols: MAX_SYMBOLS,
    ...options,
  });
}
