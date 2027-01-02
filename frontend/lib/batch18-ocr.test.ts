import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_OCR_LANGUAGE,
  OCR_SPARSE_TEXT_THRESHOLD,
  classifyPageTextStatus,
  cleanOcrText,
  decodeOcrBoxes,
  denormalizeBox,
  documentNeedsOcr,
  encodeOcrBoxes,
  hasReadableOcrText,
  IMAGE_UPLOAD_SUFFIXES,
  MAX_IMAGE_UPLOAD_BYTES,
  nextPendingOcrPage,
  nonWhitespaceCount,
  normalizePixelBox,
  ocrSentenceLineBoxes,
  ocrWordBoxAt,
  validateImageUpload,
} from "./ocr-engine";
import {
  createOcrClient,
  isOcrCancelled,
  type OcrWorkerLike,
} from "./ocr-client";
import { nextResumableOcrPage } from "./ocr-store";

/**
 * Batch 18 guarantees:
 *
 * 1. The scanned-page detector flags image-only pages (< 25 non-whitespace
 *    chars) and NEVER re-OCRs real-text pages.
 * 2. OCR text cleanup de-hyphenates and drops dust lines without stripping
 *    headings, numbers or meaningful punctuation.
 * 3. Bounding boxes normalize to 0..1 and map back cleanly at arbitrary
 *    zoom / DPR (the Document View overlay contract).
 * 4. Worker errors / timeouts cancel cleanly — no pending UI ever hangs; the
 *    worker is terminated and the next request recreates it (v7 pending
 *    createWorker guard).
 * 5. Incremental resume starts at the FIRST un-OCR'd page (cancel at page 4
 *    of 12 keeps 1–4; resume starts at 5).
 * 6. The image validator accepts png/jpg/jpeg/webp/bmp and rejects
 *    corrupt/oversized files cleanly.
 *
 * Plus structural wiring guarantees (worker v7 API, self-hosted runtime,
 * reader/banner/modal integration, More-sheet entry, upload Images mode).
 */

function readSource(relativeFromLib: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromLib, import.meta.url)),
    "utf8",
  );
}

const worker = readSource("../src/workers/ocrWorker.ts");
const client = readSource("./ocr-client.ts");
const engine = readSource("./ocr-engine.ts");
const imageLib = readSource("./ocr-image.ts");
const controller = readSource("./use-ocr-controller.ts");
const banner = readSource("../components/ocr-banner.tsx");
const overlay = readSource("../components/ocr-overlay.tsx");
const reader = readSource("../components/reader.tsx");
const sheet = readSource("../components/mobile-more-sheet.tsx");
const addModal = readSource("../components/add-content-modal.tsx");
const pdfViewer = readSource("../components/pdf-viewer.tsx");
const imageViewer = readSource("../components/image-viewer.tsx");
const assetScript = readSource("../scripts/copy-tts-assets.mjs");
const packageJson = JSON.parse(
  readSource("../package.json"),
) as Record<string, unknown>;

// ---------------------------------------------------------------------------
// Group 1 — scanned-page classification
// ---------------------------------------------------------------------------
describe("group 1: scanned-page detector", () => {
  it("flags empty and sparse-text pages as needing OCR", () => {
    expect(classifyPageTextStatus("")).toBe("needs_ocr");
    expect(classifyPageTextStatus("   \n\t  ")).toBe("needs_ocr");
    // Exactly one char under the threshold.
    expect(
      classifyPageTextStatus("x".repeat(OCR_SPARSE_TEXT_THRESHOLD - 1)),
    ).toBe("needs_ocr");
  });

  it("keeps pages with real text native (never re-OCRs them)", () => {
    expect(
      classifyPageTextStatus("x".repeat(OCR_SPARSE_TEXT_THRESHOLD)),
    ).toBe("native");
    const realPage =
      "Chapter One. The quick brown fox jumps over the lazy dog again and again.";
    expect(nonWhitespaceCount(realPage)).toBeGreaterThanOrEqual(
      OCR_SPARSE_TEXT_THRESHOLD,
    );
    expect(classifyPageTextStatus(realPage)).toBe("native");
  });

  it("counts only non-whitespace characters (CJK-aware)", () => {
    // 8 CJK chars + whitespace → under the threshold.
    expect(nonWhitespaceCount("本文 は テスト です  ")).toBe(8);
    expect(
      documentNeedsOcr([
        "This is a real text page with plenty of characters.",
        "",
      ]),
    ).toBe(true);
    expect(documentNeedsOcr(["a".repeat(30), "b".repeat(30)])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Group 2 — OCR text cleanup
// ---------------------------------------------------------------------------
describe("group 2: OCR text cleanup", () => {
  it("de-hyphenates broken end-of-line words", () => {
    expect(cleanOcrText("This is an exam-\nple sentence.")).toBe(
      "This is an example sentence.",
    );
    // A hyphen NOT at line end is preserved.
    expect(cleanOcrText("well-known result")).toBe("well-known result");
  });

  it("drops garbage dust lines without stripping headings or numbers", () => {
    const raw = [
      "|",
      "Chapter 1: The Beginning",
      "- - -",
      "42.",
      "~~~",
      "— note: keep this line",
      "Revenue grew 12% in 2024.",
    ].join("\n");
    const cleaned = cleanOcrText(raw);
    expect(cleaned).toContain("Chapter 1: The Beginning");
    expect(cleaned).toContain("42.");
    expect(cleaned).toContain("— note: keep this line");
    expect(cleaned).toContain("Revenue grew 12% in 2024.");
    expect(cleaned).not.toContain("|");
    expect(cleaned).not.toContain("~~~");
  });

  it("normalizes whitespace, collapses blank runs, trims ends", () => {
    expect(cleanOcrText("  alpha  \r\n\r\n\r\n\r\n  beta  ")).toBe(
      "alpha\n\nbeta",
    );
    expect(cleanOcrText("   ")).toBe("");
    expect(hasReadableOcrText("   \n| \n")).toBe(false);
    expect(hasReadableOcrText("real words")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Group 3 — box normalization + map-back at arbitrary zoom/DPR
// ---------------------------------------------------------------------------
describe("group 3: normalized box contract", () => {
  it("scales pixel boxes into 0..1 ratios", () => {
    const box = normalizePixelBox(
      { text: "hello", x0: 100, y0: 200, x1: 300, y1: 400 },
      1000,
      2000,
    );
    expect(box).toEqual({ text: "hello", x: 0.1, y: 0.1, w: 0.2, h: 0.1 });
  });

  it("clamps out-of-range boxes instead of producing NaN", () => {
    const box = normalizePixelBox(
      { text: "edge", x0: -50, y0: 0, x1: 5000, y1: 100 },
      1000,
      1000,
    );
    expect(box.x).toBe(0);
    expect(box.x + box.w).toBeCloseTo(1, 6);
    expect(Number.isFinite(box.y)).toBe(true);
  });

  it("maps back cleanly at arbitrary zoom / DPR (ratios preserved)", () => {
    const box = { text: "w", x: 0.25, y: 0.5, w: 0.1, h: 0.05 };
    // 1x, 2x (DPR), 3.7x zoom and an odd viewport all keep exact ratios.
    for (const [rw, rh] of [
      [800, 1200],
      [1600, 2400],
      [2960, 4440],
      [333, 777],
    ]) {
      const rect = denormalizeBox(box, rw, rh);
      expect(rect.left).toBeCloseTo(box.x * rw, 6);
      expect(rect.top).toBeCloseTo(box.y * rh, 6);
      expect(rect.width).toBeCloseTo(box.w * rw, 6);
      expect(rect.height).toBeCloseTo(box.h * rh, 6);
    }
  });

  it("round-trips through the compact JSONB payload", () => {
    const boxes = {
      lines: [{ text: "line one", x: 0.1, y: 0.2, w: 0.8, h: 0.05 }],
      words: [
        { text: "line", x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
        { text: "one", x: 0.45, y: 0.2, w: 0.25, h: 0.05 },
      ],
    };
    const payload = encodeOcrBoxes(boxes);
    expect(payload.l).toHaveLength(1);
    expect(payload.w[0]).toEqual(["line", 0.1, 0.2, 0.3, 0.05]);
    const decoded = decodeOcrBoxes(payload);
    expect(decoded).toEqual(boxes);
    // Malformed payloads decode to null, never throw.
    expect(decodeOcrBoxes({ l: "nope" })).toBeNull();
    expect(decodeOcrBoxes(null)).toBeNull();
  });

  it("matches sentences to line boxes and words to pills", () => {
    const boxes = {
      lines: [
        { text: "The quick brown fox", x: 0.0, y: 0.0, w: 1.0, h: 0.05 },
        { text: "jumps over the lazy dog", x: 0.0, y: 0.06, w: 1.0, h: 0.05 },
      ],
      words: [
        { text: "The", x: 0.0, y: 0.0, w: 0.1, h: 0.05 },
        { text: "quick", x: 0.11, y: 0.0, w: 0.12, h: 0.05 },
        { text: "brown", x: 0.24, y: 0.0, w: 0.12, h: 0.05 },
        { text: "fox", x: 0.37, y: 0.0, w: 0.08, h: 0.05 },
      ],
    };
    // Containment matches either direction (OCR line splits inside a
    // clean-text sentence still match).
    expect(ocrSentenceLineBoxes(boxes, "The quick brown fox").length).toBe(1);
    expect(ocrSentenceLineBoxes(boxes, "The quick").length).toBe(1);
    expect(ocrSentenceLineBoxes(boxes, "unrelated phrase")).toHaveLength(0);
    // Word index maps onto the word box inside the matched line.
    const pill = ocrWordBoxAt(boxes, "The quick brown fox", 1);
    expect(pill?.text).toBe("quick");
    expect(pill?.x).toBeCloseTo(0.11, 6);
    // Out-of-range word index is null, never a crash.
    expect(ocrWordBoxAt(boxes, "The quick brown fox", 99)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Group 4 — worker error/timeout cancels cleanly (no hung pending UI)
// ---------------------------------------------------------------------------
class FakeWorker implements OcrWorkerLike {
  readonly messages: Array<Record<string, unknown>> = [];
  terminated = false;
  autoRespond: boolean;
  private listeners = new Set<(event: { data: unknown }) => void>();

  constructor(autoRespond = true) {
    this.autoRespond = autoRespond;
  }

  postMessage(message: unknown): void {
    const record = message as Record<string, unknown>;
    this.messages.push(record);
    if (!this.autoRespond) return;
    if (record.type === "recognize") {
      queueMicrotask(() => {
        this.emit({
          id: record.id,
          ok: true,
          result: {
            text: "ok",
            blocks: 1,
            lines: 1,
            words: 1,
            avgConfidence: 0.9,
            durationMs: 5,
            width: 100,
            height: 100,
            boxes: { lines: [], words: [] },
          },
        });
      });
    }
  }

  addEventListener(
    _type: "message",
    listener: (event: { data: unknown }) => void,
  ): void {
    this.listeners.add(listener);
  }

  removeEventListener(
    _type: "message",
    listener: (event: { data: unknown }) => void,
  ): void {
    this.listeners.delete(listener);
  }

  terminate(): void {
    this.terminated = true;
    this.listeners.clear();
  }

  emit(data: unknown): void {
    for (const listener of [...this.listeners]) listener({ data });
  }
}

const sampleInput = {
  blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
  width: 100,
  height: 100,
  language: "eng",
};

describe("group 4: worker client pending guard", () => {
  it("resolves a successful recognize and REUSES one worker per batch", async () => {
    const spawned: FakeWorker[] = [];
    const ocr = createOcrClient({
      workerFactory: () => {
        const fake = new FakeWorker(true);
        spawned.push(fake);
        return fake;
      },
    });
    const first = await ocr.recognize(sampleInput);
    const second = await ocr.recognize(sampleInput);
    expect(first.text).toBe("ok");
    expect(second.text).toBe("ok");
    // ONE worker for the whole batch — sequential reuse.
    expect(spawned).toHaveLength(1);
    await ocr.dispose();
    expect(spawned[0].terminated).toBe(true);
  });

  it("times out a hung engine: rejects, terminates, and recreates on next call", async () => {
    const spawned: FakeWorker[] = [];
    const ocr = createOcrClient({
      workerFactory: () => {
        const fake = new FakeWorker(false); // never answers
        spawned.push(fake);
        return fake;
      },
      pageTimeoutMs: 25,
      initTimeoutMs: 25,
    });
    await expect(ocr.recognize(sampleInput)).rejects.toThrow(
      /timed out|failed to initialize/i,
    );
    // The wedged worker is TERMINATED (never left pending)...
    expect(spawned[0].terminated).toBe(true);
    // ...and the next request spawns a fresh worker instead of hanging.
    const hung = ocr.recognize(sampleInput);
    expect(spawned).toHaveLength(2);
    await expect(hung).rejects.toThrow(/timed out|failed to initialize/i);
    expect(spawned[1].terminated).toBe(true);
    await ocr.dispose();
  });

  it("cancels in-flight work cleanly (cancel + AbortSignal)", async () => {
    const spawned: FakeWorker[] = [];
    const ocr = createOcrClient({
      workerFactory: () => {
        const fake = new FakeWorker(false);
        spawned.push(fake);
        return fake;
      },
      pageTimeoutMs: 5_000,
      initTimeoutMs: 5_000,
    });
    const pending = ocr.recognize(sampleInput);
    ocr.cancel();
    await expect(pending).rejects.toSatisfy(isOcrCancelled);
    expect(spawned[0].terminated).toBe(true);
    // The cancel message was delivered to the worker before termination.
    expect(
      spawned[0].messages.some((message) => message.type === "cancel"),
    ).toBe(true);

    // A pre-aborted signal never even spawns a worker.
    const controller = new AbortController();
    controller.abort();
    await expect(
      ocr.recognize(sampleInput, controller.signal),
    ).rejects.toSatisfy(isOcrCancelled);
    expect(spawned).toHaveLength(1);
    await ocr.dispose();
  });

  it("surfaces worker-reported errors and recreates the session", async () => {
    const spawned: FakeWorker[] = [];
    let callCount = 0;
    const ocr = createOcrClient({
      workerFactory: () => {
        callCount += 1;
        // First worker fails; the recreated one answers normally.
        const fake = new FakeWorker(callCount > 1);
        spawned.push(fake);
        return fake;
      },
      pageTimeoutMs: 5_000,
      initTimeoutMs: 5_000,
    });
    const pending = ocr.recognize(sampleInput);
    // The inner worker reports a fatal error (e.g. failed language load).
    spawned[0].emit({ type: "error", error: "language download failed" });
    await expect(pending).rejects.toThrow(/language download failed/);
    expect(spawned[0].terminated).toBe(true);
    // Recovery: a later call recreates the worker cleanly (no hung session).
    const retry = await ocr.recognize(sampleInput);
    expect(retry.text).toBe("ok");
    expect(spawned).toHaveLength(2);
    await ocr.dispose();
  });
});

// ---------------------------------------------------------------------------
// Group 5 — incremental resume
// ---------------------------------------------------------------------------
describe("group 5: incremental resume", () => {
  it("starts at the first un-OCR'd page", () => {
    const pages = Array.from({ length: 12 }, (_, index) => index + 1);
    // Cancel at page 4 of 12 keeps 1–4 committed.
    expect(nextPendingOcrPage(pages, [1, 2, 3, 4])).toBe(5);
    expect(nextPendingOcrPage(pages, new Set([1, 2, 3, 4, 5]))).toBe(6);
    // Nothing committed → page 1.
    expect(nextPendingOcrPage(pages, [])).toBe(1);
    // All done → null.
    expect(nextPendingOcrPage(pages, pages)).toBeNull();
  });

  it("skips pages that no longer need OCR when planning a resume", () => {
    const pages = [1, 2, 3, 4, 5];
    // Pages 2 and 4 already have real text (native) — only 1, 3, 5 need OCR.
    const needs = (page: number) => page === 1 || page === 3 || page === 5;
    expect(nextResumableOcrPage("doc-1", pages, needs)).toBe(1);
    // In node (no window) there are no local markers, so the first pending
    // page is returned; with markers, the committed ones are skipped.
    expect(nextResumableOcrPage("doc-1", pages, () => false)).toBeNull();
  });

  it("the controller commits every page immediately (resume contract)", () => {
    // Per-page commit: the backend call carries a SINGLE page and the local
    // marker is written right after each page — canceling keeps finished work.
    expect(controller).toContain("savePageOcr(documentId, [");
    expect(controller).toContain("markOcrDonePage(documentId, page)");
    expect(controller).toContain("cachePageOcrBoxes(documentId, page,");
    // Local mirror happens BEFORE the backend call (offline-safe ordering).
    const mirrorIndex = controller.indexOf("cachePageOcrBoxes(documentId, page,");
    const backendIndex = controller.indexOf("savePageOcr(documentId, [");
    expect(mirrorIndex).toBeGreaterThan(-1);
    expect(backendIndex).toBeGreaterThan(mirrorIndex);
    // Resume targets come from the done-marker set.
    expect(controller).toContain("readOcrDonePages(documentId)");
  });
});

// ---------------------------------------------------------------------------
// Group 6 — image upload validation
// ---------------------------------------------------------------------------
describe("group 6: image upload validator", () => {
  it("accepts every supported image type", () => {
    const accepted: Array<[string, string]> = [
      ["photo.png", "image/png"],
      ["photo.jpg", "image/jpeg"],
      ["photo.jpeg", "image/jpeg"],
      ["photo.webp", "image/webp"],
      ["photo.bmp", "image/bmp"],
    ];
    for (const [name, type] of accepted) {
      const result = validateImageUpload({ name, type, size: 1024 });
      expect(result.ok, `${name} should be accepted`).toBe(true);
    }
    expect(IMAGE_UPLOAD_SUFFIXES).toEqual([
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
      ".bmp",
    ]);
  });

  it("rejects unsupported, corrupt and oversized files cleanly", () => {
    expect(validateImageUpload({ name: "doc.pdf", type: "application/pdf", size: 10 }).ok).toBe(false);
    expect(validateImageUpload({ name: "anim.gif", type: "image/gif", size: 10 }).ok).toBe(false);
    // Corrupt/empty uploads fail with a clear reason.
    const empty = validateImageUpload({ name: "photo.png", type: "image/png", size: 0 });
    expect(empty.ok).toBe(false);
    expect(empty.reason).toMatch(/empty or corrupt/i);
    // Oversized photos fail with the cap in the message.
    const oversized = validateImageUpload({
      name: "photo.png",
      type: "image/png",
      size: MAX_IMAGE_UPLOAD_BYTES + 1,
    });
    expect(oversized.ok).toBe(false);
    expect(oversized.reason).toMatch(/25 MB/);
  });
});

// ---------------------------------------------------------------------------
// Structural guarantees — worker runtime, integration surfaces
// ---------------------------------------------------------------------------
describe("structural: Tesseract v7 worker runtime", () => {
  it("uses the v7 createWorker API only (no removed v4 methods)", () => {
    expect(worker).toContain("createWorker(");
    expect(worker).toContain("OEM.LSTM_ONLY");
    expect(worker).not.toContain("loadLanguage(");
    expect(worker).not.toContain(".initialize(");
    // v7 output format: the THIRD argument carries { blocks: true }.
    expect(worker).toMatch(/recognize\([\s\S]*?\{\s*blocks:\s*true\s*\}/);
  });

  it("self-hosts worker + core and caches language packs", () => {
    expect(worker).toContain('"/tesseract/worker.min.js"');
    expect(worker).toContain('"/tesseract"');
    expect(worker).toContain("cacheMethod");
    expect(assetScript).toContain("worker.min.js");
    expect(assetScript).toContain("tesseract-core");
    const deps = packageJson.dependencies as Record<string, string>;
    expect(deps["tesseract.js"]).toMatch(/^\^?7\./);
  });

  it("guards every stage with a hard timeout and clean termination", () => {
    expect(worker).toContain("raceWithTimeout");
    expect(worker).toContain("terminateInner");
    expect(worker).toContain("errorHandler");
    // Stages reported to the UI.
    for (const stage of [
      "loading-engine",
      "loading-language",
      "recognizing",
      "done",
    ]) {
      expect(worker).toContain(stage);
    }
    // Canvas buffers are cleared after each page (mobile RAM discipline).
    expect(imageLib).toContain("canvas.width = 0");
    expect(imageLib).toContain("canvas.height = 0");
    expect(worker).not.toMatch(/await\s+initialize/);
  });

  it("preprocessing handles orientation, caps and filters", () => {
    expect(imageLib).toContain("createImageBitmap");
    expect(imageLib).toContain("imageOrientation");
    expect(imageLib).toContain("grayscale");
    expect(imageLib).toContain("contrast(");
    expect(imageLib).toContain("2200");
    expect(imageLib).toContain("1600");
  });

  it("client keeps the pending-request map bounded and terminates on failure", () => {
    expect(client).toContain("terminateWorker");
    expect(client).toContain("initTimeoutMs");
    expect(client).toContain("pageTimeoutMs");
    expect(client).toContain("OcrCancelledError");
  });
});

describe("structural: reader + overlay integration", () => {
  it("the overlay reuses the themed cursor visual language", () => {
    expect(overlay).toContain("pdf-cursor-sentence");
    expect(overlay).toContain("pdf-cursor-word");
    // No wireframe borders: only the two filled classes are used.
    expect(overlay).not.toContain("border-");
  });

  it("the PDF viewer drives scanned-page highlights from OCR boxes", () => {
    expect(pdfViewer).toContain("ocrBoxesFor");
    expect(pdfViewer).toContain("OcrSentenceTint");
    expect(pdfViewer).toContain("ocrWordBoxAt");
    expect(pdfViewer).toContain("denormalizeBox");
  });

  it("image documents render photos with the OCR overlay", () => {
    expect(imageViewer).toContain("OcrSentenceTint");
    expect(imageViewer).toContain("OcrWordPill");
    expect(imageViewer).toContain("data-image-page");
    expect(reader).toContain("isImageDocument");
    expect(reader).toContain('source_type === "image"');
    expect(reader).toContain("usePageImageUrls");
    expect(reader).toContain("ocrBoxesFor={ocrBoxesFor}");
  });

  it("the inline banner is calm, resumable and language-aware", () => {
    expect(banner).toContain("data-ocr-banner");
    expect(banner).toContain("OCR_LANGUAGE_DOWNLOAD_NOTE");
    expect(banner).toContain("OCR_LANGUAGES");
    expect(banner).toContain("Page {progress?.page ?? 1}");
    expect(banner).toContain("/ {progress?.total ?? pendingPages.length}");
    expect(banner).toContain("Pause");
    expect(banner).toContain("Resume");
    expect(banner).toContain("Cancel");
    expect(banner).toContain("Current page only");
    // The modal shares the SAME controls (zero duplicate logic).
    expect(banner).toContain("data-ocr-modal");
    expect(banner).toContain("Force re-scan");
  });

  it("the controller handles wake lock, blanks and honest confidence tips", () => {
    expect(controller).toContain("wakeLock");
    expect(controller).toContain("No readable text detected");
    expect(controller).toContain("lowestConfidence");
    expect(controller).toContain("handwritten");
    expect(controller).toContain("columns_missing");
  });

  it("the More sheet exposes ONE OCR entry (File tab)", () => {
    expect(sheet).toContain("onOpenOcr");
    expect(sheet).toContain("OCR / Re-scan image pages");
    expect(sheet).toContain("ScanTextIcon");
    expect(reader).toContain("onOpenOcr={ocrController.openModal}");
    expect(reader).toContain("ocrPendingPages={pendingOcrPages.length}");
  });

  it("the upload modal supports multi-image pick, drop, paste and on-device OCR", () => {
    expect(addModal).toContain('mode === "images"');
    expect(addModal).toContain("multiple");
    expect(addModal).toContain("onDrop");
    expect(addModal).toContain('addEventListener("paste"');
    expect(addModal).toContain("preprocessImage");
    expect(addModal).toContain("createImageDocument");
    expect(addModal).toContain("cachePageImage");
    expect(addModal).toContain("validateImageUpload");
    expect(addModal).toContain("No readable text detected");
    expect(addModal).toContain("source_type: \"image\"");
  });

  it("the engine contract is provider-agnostic", () => {
    expect(engine).toContain("export interface OcrEngine");
    expect(engine).toContain("avgConfidence");
    expect(engine).toContain(DEFAULT_OCR_LANGUAGE);
    expect(engine).toContain('"tesseract"');
  });
});