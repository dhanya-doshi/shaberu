import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Structural guarantees for Batch 12: permanent PDF storage / offline cache
 * UI + Render cold-start handling. Vitest runs in node, so these assert the
 * shipped component source directly.
 */

function readSource(relativeFromLib: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromLib, import.meta.url)),
    "utf8",
  );
}

const viewer = readSource("../components/pdf-viewer.tsx");
const reader = readSource("../components/reader.tsx");
const readPage = readSource("../app/read/[id]/page.tsx");
const homePage = readSource("../app/page.tsx");
const addModal = readSource("../components/add-content-modal.tsx");
const appearance = readSource("../components/appearance-settings.tsx");
const api = readSource("./api.ts");
const documentCard = readSource("../components/document-card.tsx");
const documentCover = readSource("../components/document-cover.tsx");
const depthCarousel = readSource("../components/depth-carousel.tsx");

describe("missing PDF banner + restore in Document View", () => {
  it("renders the exact calm banner copy with a Restore PDF control", () => {
    expect(viewer).toContain(
      "Original PDF missing from server — re-upload to restore Document View",
    );
    expect(viewer).toContain("Restore PDF");
    expect(viewer).toContain("restoreDocumentPdf");
    expect(viewer).toContain("handleRestoreFile");
  });

  it("checks the IndexedDB PDF blob cache before the network and caches downloads", () => {
    expect(viewer).toContain("getPdfBlob(documentId)");
    expect(viewer).toContain("savePdfBlob(documentId, blob)");
    expect(viewer).toContain("fetchDocumentPdfBlob(documentId");
  });

  it("keeps Document View available for PDFs whose original file is missing", () => {
    expect(reader).toContain("book.source_type === \"pdf\"");
    expect(reader).toContain(`${"${API_URL}"}/api/documents/${"${book.id}"}/file`);
    expect(reader).toContain("fileAvailable={book.file_available}");
    expect(reader).toContain("onRestored");
  });

  it("opens cached documents immediately before the server responds", () => {
    expect(readPage).toContain("const initialCache = readCachedDocument(documentId);");
    expect(readPage).toContain("setDocument(initialCache)");
  });
});

describe("upload caches the raw PDF blob immediately", () => {
  it("saves the selected PDF file into IndexedDB after a persisted upload", () => {
    expect(addModal).toContain("savePdfBlob(result.document_id, selectedFile)");
    expect(addModal).toContain("Text-based PDFs up to 50 MB.");
  });

  it("uses /file (not legacy /pdf) for cover fallbacks", () => {
    expect(documentCard).toContain("/api/documents/${docId}/file");
    expect(documentCover).toContain("/api/documents/${docId}/file");
    expect(depthCarousel).toContain("/api/documents/${document.id}/file");
  });
});

describe("Render cold-start handling on the library page", () => {
  it("shows a subtle Waking server… badge while keeping cached cards", () => {
    expect(homePage).toContain("Waking server…");
    expect(homePage).toContain("data-waking-badge");
    expect(homePage).toContain("onWakingChange");
    expect(homePage).not.toContain("backend returned no documents");
  });

  it("only shows the empty state after a confirmed 200 [] response", () => {
    expect(homePage).toContain("libraryConfirmedEmpty");
    expect(homePage).toContain("setLibraryConfirmedEmpty(data.length === 0)");
    expect(homePage).toContain("shouldPreserveCachedLibrary");
  });

  it("retries listDocuments with the 2s/4s/8s/12s schedule", () => {
    expect(api).toContain("COLD_START_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 12_000]");
    expect(api).toContain("requestWithColdStartRetry");
  });
});

describe("Clear offline PDF cache control", () => {
  it("is exposed in settings and calls clearPdfBlobCache", () => {
    expect(appearance).toContain("Clear offline PDF cache");
    expect(appearance).toContain("clearPdfBlobCache");
  });
});
