"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { Reader } from "@/components/reader";
import { ApiError, errorMessage, getDocument } from "@/lib/api";
import {
  readCachedDocument,
  removeCachedDocument,
  writeCachedDocument,
} from "@/lib/library-cache";
import type { DocumentDetail } from "@/lib/types";

const STALE_MESSAGE =
  "This older item was stored in temporary memory before database persistence was enabled. Please re-upload or re-paste it once to save it permanently.";

export default function ReadPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const documentId = typeof params.id === "string" ? params.id : "";
  const [document, setDocument] = useState<DocumentDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(true);
  const [waking, setWaking] = useState(false);

  useEffect(() => {
    if (!documentId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setStale(false);
    setWaking(false);

    // Show this device's saved copy immediately so Document View opens even
    // while Render is asleep/offline (the raw PDF blob lives in IndexedDB).
    const initialCache = readCachedDocument(documentId);
    if (initialCache) {
      setDocument(initialCache);
      setLoading(false);
    }

    getDocument(documentId, {
      onWakingChange: (value) => {
        if (!cancelled) setWaking(value);
      },
    })
      .then((data) => {
        if (cancelled) return;
        setDocument(data);
        writeCachedDocument(data);
        setError(null);
        setStale(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        // A 404 means the item only ever lived in temporary server memory (or
        // in a stale browser cache). Prefer the locally cached pages so the
        // reader still opens; otherwise show the actionable stale message.
        if (cause instanceof ApiError && cause.status === 404) {
          const cached = readCachedDocument(documentId);
          if (cached) {
            // The PDF route depends on the same missing record; the viewer
            // still checks IndexedDB for cached bytes and shows Restore when
            // the original is gone.
            setDocument({ ...cached, pdf_url: null });
            setStale(false);
            setError(null);
          } else {
            setStale(true);
          }
        } else {
          const cached = readCachedDocument(documentId);
          if (cached) {
            // Offline/asleep backend: keep the cached document readable.
            setDocument(cached);
            setError(null);
          } else {
            setError(errorMessage(cause));
          }
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
          setWaking(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [documentId]);

  const handleRemoveStale = useCallback(() => {
    removeCachedDocument(documentId);
    router.push("/");
  }, [documentId, router]);

  if (loading) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-10">
        <div className="h-4 w-24 animate-pulse rounded bg-white/[0.05]" />
        <div className="mt-6 h-10 w-2/3 animate-pulse rounded bg-white/[0.05]" />
        <div className="mt-10 space-y-3">
          {[0, 1, 2, 3, 4, 5].map((key) => (
            <div
              key={key}
              className="h-4 animate-pulse rounded bg-white/[0.04]"
              style={{ width: `${96 - (key % 3) * 8}%` }}
            />
          ))}
        </div>
        {waking && (
          <p
            role="status"
            data-waking-badge=""
            className="mt-6 font-mono text-[10px] uppercase tracking-[0.18em] text-white/40"
          >
            Waking server…
          </p>
        )}
      </main>
    );
  }

  if (stale) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-sm font-semibold">This document is no longer available.</p>
        <p className="mt-2 text-xs leading-relaxed text-white/50">{STALE_MESSAGE}</p>
        <div className="mt-6 flex flex-col items-center gap-2 sm:flex-row">
          <button type="button" className="btn-primary" onClick={handleRemoveStale}>
            Remove from library
          </button>
          <Link href="/" className="btn-ghost">
            Back to library
          </Link>
        </div>
      </main>
    );
  }

  if (error || !document) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-sm font-semibold">This document could not be opened.</p>
        <p className="mt-2 text-xs text-white/50">{error ?? "Document not found."}</p>
        <Link href="/" className="btn-ghost mt-6">
          Back to library
        </Link>
      </main>
    );
  }

  if (!document.pages || document.pages.length === 0) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-sm font-semibold">No pages found.</p>
        <p className="mt-2 text-xs text-white/50">
          This document was stored without extractable text.
        </p>
        <Link href="/" className="btn-ghost mt-6">
          Back to library
        </Link>
      </main>
    );
  }

  return <Reader key={document.id} book={document} />;
}
