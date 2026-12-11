"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

import { Reader } from "@/components/reader";
import { errorMessage, getDocument } from "@/lib/api";
import type { DocumentDetail } from "@/lib/types";

export default function ReadPage() {
  const params = useParams<{ id: string }>();
  const documentId = typeof params.id === "string" ? params.id : "";
  const [document, setDocument] = useState<DocumentDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!documentId) return;
    let cancelled = false;
    setLoading(true);
    getDocument(documentId)
      .then((data) => {
        if (!cancelled) setDocument(data);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessage(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [documentId]);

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

  if (document.pages.length === 0) {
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

  return <Reader book={document} />;
}
