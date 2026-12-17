"use client";

import { useEffect, useState } from "react";

import {
  buildProceduralCover,
  isPdfSource,
  readCachedCover,
  renderPdfPageCover,
  writeCachedCover,
} from "@/lib/covers";
import type { DocumentSummary } from "@/lib/types";

interface DocumentCoverProps {
  document: DocumentSummary;
  pdfUrl?: string | null;
  excerpt?: string | null;
  className?: string;
}

/**
 * Visual 3:4 library cover: server WebP first, lazily rendered PDF page 1 for
 * old documents, then a typographic mini-page fallback for text sources.
 */
export function DocumentCover({
  document,
  pdfUrl = null,
  excerpt = null,
  className = "",
}: DocumentCoverProps) {
  const serverCover = document.cover_url?.trim() || null;
  const [lazyCover, setLazyCover] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const id = document.id || document.document_id;
    if (!id || serverCover || failed || !isPdfSource(document) || !pdfUrl) {
      setLazyCover(null);
      return () => {
        cancelled = true;
      };
    }

    const load = async () => {
      const cached = await readCachedCover(id);
      if (cancelled) return;
      if (cached) {
        setLazyCover(cached);
        return;
      }
      const rendered = await renderPdfPageCover(pdfUrl);
      if (cancelled || !rendered) return;
      setLazyCover(rendered);
      void writeCachedCover(id, rendered);
    };
    void load();

    return () => {
      cancelled = true;
    };
  }, [document, failed, pdfUrl, serverCover]);

  const src =
    serverCover ??
    lazyCover ??
    buildProceduralCover({
      title: document.title,
      excerpt,
      sourceType: document.source_type,
    });

  return (
    <div className={`document-cover ${className}`.trim()}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => {
          if (serverCover || lazyCover) setFailed(true);
        }}
      />
    </div>
  );
}
