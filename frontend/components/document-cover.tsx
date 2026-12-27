"use client";

import { useEffect, useState, type SyntheticEvent } from "react";

import {
  buildProceduralCover,
  isApiAssetUrl,
  isPdfSource,
  loadServerCover,
  readCachedCover,
  renderPdfPageCover,
  resolveCoverUrl,
  writeCachedCover,
} from "@/lib/covers";
import type { DocumentSummary } from "@/lib/types";

interface DocumentCoverProps {
  document: DocumentSummary;
  pdfUrl?: string | null;
  excerpt?: string | null;
  className?: string;
  /** Speed-adjusted listening duration shown as a cover badge (e.g. "12m"). */
  durationLabel?: string | null;
}

type CoverStage = "server" | "pdf" | "fallback";

/**
 * Visual 3:4 library cover with a guaranteed fallback chain:
 * authenticated server cover -> IndexedDB-cached or lazily rendered PDF page 1
 * -> clean typographic mini-book. Any <img> error immediately hides the broken
 * image and advances the stage, so a browser broken-image icon never appears.
 */
export function DocumentCover({
  document,
  pdfUrl = null,
  excerpt = null,
  className = "",
  durationLabel = null,
}: DocumentCoverProps) {
  const docId = document.id || document.document_id || "";
  const serverCoverUrl = resolveCoverUrl(document.cover_url);
  const canRenderPdf = isPdfSource(document) && Boolean(docId || pdfUrl);
  const fallbackSrc = buildProceduralCover({
    title: document.title,
    excerpt,
    sourceType: document.source_type,
  });

  const [stage, setStage] = useState<CoverStage>(
    serverCoverUrl ? "server" : canRenderPdf ? "pdf" : "fallback",
  );
  const [serverSrc, setServerSrc] = useState<string | null>(
    serverCoverUrl && !isApiAssetUrl(serverCoverUrl) ? serverCoverUrl : null,
  );
  const [pdfSrc, setPdfSrc] = useState<string | null>(null);

  // Load API covers with identity headers; external/signed URLs load directly.
  useEffect(() => {
    if (!serverCoverUrl || stage !== "server") return;
    if (!isApiAssetUrl(serverCoverUrl)) {
      setServerSrc(serverCoverUrl);
      return;
    }
    let cancelled = false;
    let revoke: (() => void) | undefined;
    const load = async () => {
      const loaded = await loadServerCover(serverCoverUrl);
      if (cancelled) {
        loaded?.revoke?.();
        return;
      }
      if (!loaded) {
        setStage(canRenderPdf ? "pdf" : "fallback");
        return;
      }
      revoke = loaded.revoke;
      setServerSrc(loaded.src);
    };
    void load().catch(() => {
      if (!cancelled) setStage(canRenderPdf ? "pdf" : "fallback");
    });
    return () => {
      cancelled = true;
      revoke?.();
    };
  }, [canRenderPdf, serverCoverUrl, stage]);

  // Render PDF page 1 lazily (cached in IndexedDB) once the server cover fails
  // or is absent, then fall through to the typographic mini-book.
  useEffect(() => {
    if (stage !== "pdf") return;
    if (!canRenderPdf) {
      setStage("fallback");
      return;
    }
    let cancelled = false;
    const load = async () => {
      if (docId) {
        const cached = await readCachedCover(docId);
        if (cancelled) return;
        if (cached) {
          setPdfSrc(cached);
          return;
        }
      }
      const target = pdfUrl ?? (docId ? `/api/documents/${docId}/file` : null);
      if (!target) {
        if (!cancelled) setStage("fallback");
        return;
      }
      const rendered = await renderPdfPageCover(target);
      if (cancelled) return;
      if (!rendered) {
        setStage("fallback");
        return;
      }
      setPdfSrc(rendered);
      if (docId) void writeCachedCover(docId, rendered);
    };
    void load().catch(() => {
      if (!cancelled) setStage("fallback");
    });
    return () => {
      cancelled = true;
    };
  }, [canRenderPdf, docId, pdfUrl, stage]);

  const hideBrokenImage = (
    event: SyntheticEvent<HTMLImageElement>,
    nextStage: CoverStage,
  ) => {
    // Hide synchronously so the broken-image glyph never paints.
    event.currentTarget.style.display = "none";
    setStage(nextStage);
  };

  const activeSrc =
    stage === "server"
      ? serverSrc
      : stage === "pdf"
        ? pdfSrc
        : fallbackSrc;

  return (
    <div className={`document-cover ${className}`.trim()}>
      {activeSrc && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={`${stage}-${activeSrc.slice(0, 48)}`}
          src={activeSrc}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={(event) => {
            if (stage === "server") {
              hideBrokenImage(event, canRenderPdf ? "pdf" : "fallback");
            } else if (stage === "pdf") {
              hideBrokenImage(event, "fallback");
            } else {
              event.currentTarget.style.display = "none";
            }
          }}
        />
      )}
      {stage === "server" && !serverSrc && (
        <span className="sr-only">Loading cover for {document.title}</span>
      )}
      {durationLabel && (
        <span
          className="document-cover-badge font-mono tabular-nums"
          aria-label={`Estimated listening time ${durationLabel} at current speed`}
        >
          {durationLabel}
        </span>
      )}
    </div>
  );
}
