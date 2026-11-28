/**
 * pdf.js (used by pdf-parse) runs its parser in a "fake worker" on Node. Unless
 * `globalThis.pdfjsWorker` is set, the first PDF call in the process loads that
 * worker lazily via a dynamic `import()` of pdf.worker.mjs - in a request, with
 * the tsx loader in dev. That first load was observed to stall for ~30s while the
 * UI was busy (local parse timing out in the browser), and it always costs the
 * first user a slow parse.
 *
 * preloadPdfWorker() loads the worker module once, up front (server start), and
 * hands it to pdf.js via globalThis.pdfjsWorker so no request ever waits for it.
 * Same pdfjs-dist build (legacy) that pdf-parse imports.
 */
let ready: Promise<void> | undefined;

export function preloadPdfWorker(): Promise<void> {
  ready ??= import("pdfjs-dist/legacy/build/pdf.worker.mjs" as string)
    .then((worker: unknown) => {
      const g = globalThis as { pdfjsWorker?: unknown };
      g.pdfjsWorker ??= worker;
    })
    .catch((err: unknown) => {
      // Not fatal: pdf.js falls back to its own lazy load.
      ready = undefined;
      console.warn("[pdf] could not preload the pdf.js worker:", err);
    });
  return ready;
}
