"use client";

/**
 * Object-URL cache for image documents' original photos (Batch 18).
 *
 * Resolution order per page: IndexedDB blob cache (Batch 12 store, populated
 * at upload time AND on every OCR run) → API stream (identity headers) →
 * cache for next time. Object URLs are capped (LRU-ish: oldest revoked) so a
 * long photo document can never leak memory, and everything is revoked on
 * document change / unmount.
 */

import { useEffect, useRef, useState } from "react";

import { fetchDocumentPageImageBlob } from "@/lib/api";
import { cachePageImage, getPageImage } from "@/lib/ocr-store";

/** Live object URLs kept at once (windowed views need ±1; 8 is generous). */
const URL_CACHE_LIMIT = 8;

export function usePageImageUrls(
  documentId: string,
  enabled: boolean,
  pageNumbers: number[],
): Record<number, string | null> {
  const [urls, setUrls] = useState<Record<number, string | null>>({});
  const createdRef = useRef<string[]>([]);
  const resolvedRef = useRef<Set<number>>(new Set());
  const inFlightRef = useRef<Set<number>>(new Set());

  // New document (or unmount): reset the per-document state and revoke every
  // object URL created for the previous one.
  useEffect(() => {
    resolvedRef.current = new Set();
    inFlightRef.current = new Set();
    setUrls({});
    return () => {
      for (const url of createdRef.current) URL.revokeObjectURL(url);
      createdRef.current = [];
    };
  }, [documentId]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const load = async (page: number) => {
      if (resolvedRef.current.has(page) || inFlightRef.current.has(page)) {
        return;
      }
      inFlightRef.current.add(page);
      let objectUrl: string | null = null;
      try {
        let blob = await getPageImage(documentId, page).catch(() => null);
        if (!blob) {
          blob = await fetchDocumentPageImageBlob(documentId, page);
          await cachePageImage(documentId, page, blob).catch(() => undefined);
        }
        objectUrl = URL.createObjectURL(blob);
        createdRef.current.push(objectUrl);
      } catch {
        objectUrl = null;
      }
      inFlightRef.current.delete(page);
      if (cancelled) return;
      resolvedRef.current.add(page);
      const resolvedUrl = objectUrl;
      setUrls((current) => ({ ...current, [page]: resolvedUrl }));

      // Cap live object URLs: revoke the oldest beyond the limit.
      while (createdRef.current.length > URL_CACHE_LIMIT) {
        const oldest = createdRef.current.shift();
        if (!oldest) break;
        URL.revokeObjectURL(oldest);
        setUrls((current) => {
          const next: Record<number, string | null> = {};
          for (const [key, value] of Object.entries(current)) {
            if (value !== oldest) next[Number(key)] = value;
          }
          return next;
        });
      }
    };

    for (const page of pageNumbers) void load(page);
    return () => {
      cancelled = true;
    };
  }, [documentId, enabled, pageNumbers]);

  return urls;
}