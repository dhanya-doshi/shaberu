"use client";

import { useEffect, useState, type FormEvent } from "react";

import {
  CheckIcon,
  ReportIssueIcon,
  XIcon,
} from "@/components/icons";
import { errorMessage, submitSupportReport } from "@/lib/api";
import {
  REPORT_ISSUE_EVENT,
  SUPPORT_CATEGORIES,
  collectSupportMetadata,
  openReportIssueModal,
} from "@/lib/support";
import type {
  SupportReportCategory,
  SupportReportResponse,
} from "@/lib/types";

export function ReportIssueButton({
  compact = false,
  className = "",
}: {
  compact?: boolean;
  className?: string;
}) {
  if (compact) {
    return (
      <button
        type="button"
        className={`icon-button h-10 w-10 ${className}`}
        aria-label="Report an Issue"
        title="Report an Issue"
        onClick={openReportIssueModal}
      >
        <ReportIssueIcon className="h-4 w-4" />
      </button>
    );
  }
  return (
    <button
      type="button"
      className={`btn-ghost px-3 py-2 text-xs ${className}`}
      onClick={openReportIssueModal}
    >
      <ReportIssueIcon className="h-3.5 w-3.5" />
      Report an Issue
    </button>
  );
}

function ReportIssueModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [category, setCategory] = useState<SupportReportCategory>("bug");
  const [description, setDescription] = useState("");
  const [email, setEmail] = useState("");
  const [metadata, setMetadata] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SupportReportResponse | null>(null);

  useEffect(() => {
    if (!open) return;
    setCategory("bug");
    setDescription("");
    setEmail("");
    setError(null);
    setResult(null);
    setBusy(false);
    setMetadata(collectSupportMetadata());
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanDescription = description.trim();
    if (cleanDescription.length < 5) {
      setError("Please describe the issue in at least 5 characters.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await submitSupportReport({
        category,
        description: cleanDescription,
        email: email.trim() || null,
        metadata,
      });
      setResult(response);
      if (!response.delivered && response.mailto_url) {
        try {
          window.location.href = response.mailto_url;
        } catch {
          // The visible mailto link remains available as a fallback.
        }
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[130] flex items-end justify-center px-3 py-4 sm:items-center">
      <button
        type="button"
        aria-label="Close report issue dialog"
        onClick={onClose}
        className="absolute inset-0 cursor-default bg-black/75 backdrop-blur-sm"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-issue-title"
        className="relative flex max-h-[90vh] w-full max-w-md flex-col overflow-y-auto rounded-3xl border border-line bg-black p-5 shadow-2xl"
      >
        <header className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-accent/40 bg-accent/10 text-accent">
              <ReportIssueIcon className="h-4 w-4" />
            </span>
            <div>
              <h2
                id="report-issue-title"
                className="text-sm font-semibold tracking-tight"
              >
                Report an Issue
              </h2>
              <p className="mt-0.5 text-[11px] text-white/40">
                Sent straight to the Shaberu team.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-button h-9 w-9 shrink-0"
            aria-label="Close report issue dialog"
            onClick={onClose}
          >
            <XIcon className="h-4 w-4" />
          </button>
        </header>

        {result ? (
          <div className="py-2 text-center">
            <span
              className={`mx-auto flex h-12 w-12 items-center justify-center rounded-full border ${
                result.delivered
                  ? "border-accent/50 bg-accent/10 text-accent"
                  : "border-line bg-white/[0.03] text-white/70"
              }`}
            >
              <CheckIcon className="h-5 w-5" />
            </span>
            <p className="mt-4 text-sm font-semibold">
              {result.delivered ? "Report sent" : "One more step"}
            </p>
            <p className="mx-auto mt-2 max-w-sm text-xs leading-relaxed text-white/55">
              {result.message}
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              {!result.delivered && result.mailto_url && (
                <a href={result.mailto_url} className="btn-primary px-4 py-2 text-xs">
                  Open email app
                </a>
              )}
              <button
                type="button"
                className="btn-ghost px-4 py-2 text-xs"
                onClick={onClose}
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
            <fieldset>
              <legend className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/45">
                Category
              </legend>
              <div className="mt-2 grid grid-cols-3 gap-1.5">
                {SUPPORT_CATEGORIES.map((option) => {
                  const active = category === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={active}
                      title={option.hint}
                      onClick={() => setCategory(option.id)}
                      className={`rounded-xl border px-2 py-2 text-[11px] font-medium leading-tight transition ${
                        active
                          ? "border-accent/70 bg-accent/15 text-white"
                          : "border-line bg-white/[0.02] text-white/55 hover:border-accent/40 hover:text-white"
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <label className="block">
              <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/45">
                Description
              </span>
              <textarea
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                rows={4}
                maxLength={4000}
                required
                autoFocus
                placeholder="What happened, or what would make Shaberu better?"
                className="mt-2 w-full resize-y rounded-xl border border-line bg-white/[0.03] px-3 py-2.5 text-xs leading-relaxed text-white outline-none transition placeholder:text-white/25 focus:border-accent/60"
              />
            </label>

            <label className="block">
              <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/45">
                Your email <span className="normal-case tracking-normal text-white/30">(optional)</span>
              </span>
              <input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                maxLength={254}
                autoComplete="email"
                placeholder="you@example.com"
                className="mt-2 w-full rounded-xl border border-line bg-white/[0.03] px-3 py-2.5 text-xs text-white outline-none transition placeholder:text-white/25 focus:border-accent/60"
              />
            </label>

            <details className="rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-[11px] text-white/50">
              <summary className="cursor-pointer select-none font-medium text-white/60">
                Browser &amp; device details attached automatically
              </summary>
              <dl className="mt-2 space-y-1">
                {Object.entries(metadata).map(([key, value]) => (
                  <div key={key} className="flex gap-2">
                    <dt className="shrink-0 font-mono text-white/35">{key}</dt>
                    <dd className="min-w-0 break-all text-white/55">{value}</dd>
                  </div>
                ))}
              </dl>
            </details>

            {error && (
              <p className="rounded-xl border border-red-400/30 bg-red-400/10 px-3 py-2 text-[11px] text-red-200">
                {error}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                className="btn-ghost px-4 py-2 text-xs"
                onClick={onClose}
                disabled={busy}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary px-4 py-2 text-xs"
                disabled={busy}
              >
                {busy ? "Sending…" : "Send Report"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

/** Single modal host mounted at the root; buttons anywhere can open it. */
export function ReportIssueModalHost() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(REPORT_ISSUE_EVENT, onOpen);
    return () => window.removeEventListener(REPORT_ISSUE_EVENT, onOpen);
  }, []);

  return <ReportIssueModal open={open} onClose={() => setOpen(false)} />;
}
