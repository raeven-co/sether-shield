// Reads the text in an image with Tesseract (WASM), off the main thread.
//
// A classic worker: the core loads with importScripts(). Every file comes from
// the extension itself (vendor/tesseract, copied at build time), so this works
// offline and the image never leaves the device. Messages in: { id, base,
// image: PNG bytes }. Messages out: { id, tsv } or { id, error }.

interface TessApi {
  Init(datapath: null, language: string, oem: number): number;
  SetVariable(name: string, value: string): boolean;
  SetImageFile(exif: number, angle: number): number;
  Recognize(monitor: null): number;
  GetTSVText(page: number): string;
  Clear(): void;
}

interface TessModule {
  FS: { writeFile(path: string, data: Uint8Array): void; unlink(path: string): void };
  TessBaseAPI: new () => TessApi;
}

interface Scope {
  importScripts(...urls: string[]): void;
  postMessage(message: unknown): void;
  onmessage: ((e: MessageEvent<{ id: number; base: string; image: ArrayBuffer }>) => void) | null;
  TesseractCore?: (options: Record<string, unknown>) => Promise<TessModule>;
}

const scope = self as unknown as Scope;

/** OEM 1: the LSTM engine only, the one the bundled model and core carry. */
const LSTM_ONLY = 1;
/** PSM 6: one block of text. Table rows stay on one line, where the wide-gap
 *  rule in ocr-core.ts splits the cells (the setting the feasibility run used). */
const SINGLE_BLOCK = '6';

let engine: Promise<{ api: TessApi; mod: TessModule }> | null = null;

async function gunzip(data: ArrayBuffer): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function start(base: string): Promise<{ api: TessApi; mod: TessModule }> {
  engine ??= (async () => {
    scope.importScripts(`${base}/tesseract-core-simd-lstm.wasm.js`);
    if (!scope.TesseractCore) throw new Error('the OCR engine did not load');
    const mod = await scope.TesseractCore({ TesseractProgress() {} });
    const model = await fetch(`${base}/eng.traineddata.gz`);
    if (!model.ok) throw new Error('the OCR model did not load');
    mod.FS.writeFile('/eng.traineddata', await gunzip(await model.arrayBuffer()));
    const api = new mod.TessBaseAPI();
    if (api.Init(null, 'eng', LSTM_ONLY) !== 0) throw new Error('the OCR engine did not start');
    api.SetVariable('tessedit_pageseg_mode', SINGLE_BLOCK);
    return { api, mod };
  })();
  // A failed start is not cached: the next image tries again.
  engine.catch(() => {
    engine = null;
  });
  return engine;
}

scope.onmessage = async (e) => {
  const { id, base, image } = e.data;
  try {
    const { api, mod } = await start(base);
    mod.FS.writeFile('/input', new Uint8Array(image));
    if (api.SetImageFile(1, 0) === 1) throw new Error('the image could not be read');
    api.Recognize(null);
    const tsv = api.GetTSVText(0);
    api.Clear();
    mod.FS.unlink('/input');
    scope.postMessage({ id, tsv });
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
