"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import {
  BookIcon,
  ChartIcon,
  ChevronLeftIcon,
  HeadphonesIcon,
} from "@/components/icons";
import { errorMessage, getUsageStatistics } from "@/lib/api";
import {
  formatUsageDuration,
  formatUsageWords,
  getUsageTimezoneOffsetMinutes,
} from "@/lib/usage-analytics";
import type { UsageBreakdown, UsageStatistics } from "@/lib/types";

const TIMEFRAMES: Array<{
  key: "daily" | "weekly" | "monthly" | "yearly";
  label: string;
  hint: string;
}> = [
  { key: "daily", label: "Daily", hint: "Today's active and passive time" },
  {
    key: "weekly",
    label: "Weekly",
    hint: "Average per day across the last 7 days",
  },
  { key: "monthly", label: "Monthly", hint: "This calendar month" },
  { key: "yearly", label: "Yearly", hint: "This calendar year" },
];

function BreakdownCard({
  label,
  hint,
  breakdown,
}: {
  label: string;
  hint: string;
  breakdown: UsageBreakdown;
}) {
  const activeWidth = Math.min(Math.max(breakdown.active_percent, 0), 100);
  const passiveWidth = Math.min(Math.max(breakdown.passive_percent, 0), 100);

  return (
    <article className="rounded-2xl border border-line bg-white/[0.02] p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">{label}</h2>
          <p className="mt-0.5 text-[11px] text-white/40">{hint}</p>
        </div>
        <span className="shrink-0 text-xs font-medium text-accent">
          {formatUsageDuration(breakdown.total_seconds)}
        </span>
      </div>

      <div
        className="mt-4 flex h-2 overflow-hidden rounded-full bg-white/5"
        role="img"
        aria-label={`${label}: ${breakdown.active_percent}% active, ${breakdown.passive_percent}% passive`}
      >
        <span
          className="h-full bg-accent"
          style={{ width: `${activeWidth}%` }}
        />
        <span
          className="h-full bg-white/25"
          style={{ width: `${passiveWidth}%` }}
        />
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <div className="rounded-xl border border-accent/30 bg-accent/10 px-3 py-2.5">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-accent">
            Active
          </p>
          <p className="mt-1.5 text-lg font-semibold leading-none tracking-tight">
            {formatUsageDuration(breakdown.active_seconds)}
          </p>
          <p className="mt-1.5 text-[11px] text-white/55">
            {breakdown.active_percent.toFixed(1)}% ·{" "}
            {formatUsageWords(breakdown.active_words)} words
          </p>
        </div>
        <div className="rounded-xl border border-line bg-black/40 px-3 py-2.5">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/50">
            Passive
          </p>
          <p className="mt-1.5 text-lg font-semibold leading-none tracking-tight">
            {formatUsageDuration(breakdown.passive_seconds)}
          </p>
          <p className="mt-1.5 text-[11px] text-white/55">
            {breakdown.passive_percent.toFixed(1)}% ·{" "}
            {formatUsageWords(breakdown.passive_words)} words
          </p>
        </div>
      </div>
    </article>
  );
}

export default function StatisticsPage() {
  const [stats, setStats] = useState<UsageStatistics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await getUsageStatistics(getUsageTimezoneOffsetMinutes());
      setStats(result);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-5 pb-24 pt-8 sm:px-8">
      <header className="flex items-center justify-between gap-3">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-white/60 transition hover:text-accent"
        >
          <ChevronLeftIcon className="h-4 w-4" />
          Library
        </Link>
        <div className="flex items-center gap-2">
          <ChartIcon className="h-4 w-4 text-accent" />
          <span className="text-xs font-semibold uppercase tracking-[0.2em] text-white/45">
            Usage Statistics
          </span>
        </div>
      </header>

      <section className="mt-10">
        <p className="text-xs uppercase tracking-[0.28em] text-accent">
          Listening &amp; reading
        </p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">
          Active vs. Passive
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-white/55">
          Active time counts when the tab is visible and focused. Passive time
          counts background-tab or lock-screen audio playback. Weekly values are
          averaged per day across the last seven days.
        </p>
      </section>

      {error && (
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-4 py-3 text-xs text-white/70">
          <span>{error}</span>
          <button
            type="button"
            className="text-accent underline-offset-4 hover:underline"
            onClick={() => void load()}
          >
            Retry
          </button>
        </div>
      )}

      {loading && !stats ? (
        <div className="mt-8 grid gap-3 sm:grid-cols-2">
          {TIMEFRAMES.map((timeframe) => (
            <div
              key={timeframe.key}
              className="h-52 animate-pulse rounded-2xl border border-line bg-white/[0.02]"
            />
          ))}
        </div>
      ) : stats ? (
        <>
          <section
            aria-label="Active and passive breakdown by timeframe"
            className="mt-8 grid gap-3 sm:grid-cols-2"
          >
            {TIMEFRAMES.map((timeframe) => (
              <BreakdownCard
                key={timeframe.key}
                label={timeframe.label}
                hint={timeframe.hint}
                breakdown={stats[timeframe.key]}
              />
            ))}
          </section>

          <section aria-label="Book statistics" className="mt-12">
            <div className="flex items-end justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.18em] text-white/50">
                  <BookIcon className="h-4 w-4" />
                  Per-Book Statistics
                </h2>
                <p className="mt-1 text-[11px] text-white/35">
                  Lifetime Active Time and Passive Time for each book
                </p>
              </div>
              <span className="text-xs text-white/35">
                {stats.books.length}{" "}
                {stats.books.length === 1 ? "book" : "books"}
              </span>
            </div>

            {stats.books.length === 0 ? (
              <div className="mt-4 rounded-2xl border border-dashed border-line px-6 py-12 text-center">
                <HeadphonesIcon className="mx-auto h-6 w-6 text-white/25" />
                <p className="mt-3 text-sm font-medium text-white/65">
                  No book activity yet.
                </p>
                <p className="mt-1 text-xs text-white/40">
                  Heartbeats from listening and reading will appear here.
                </p>
              </div>
            ) : (
              <ul className="mt-4 space-y-2">
                {stats.books.map((book) => (
                  <li
                    key={book.document_id}
                    className="rounded-2xl border border-line bg-white/[0.02] p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <Link
                        href={`/read/${book.document_id}`}
                        className="line-clamp-2 text-sm font-semibold leading-snug transition hover:text-accent"
                      >
                        {book.title}
                      </Link>
                      <span className="shrink-0 text-xs text-white/45">
                        {formatUsageDuration(book.total_seconds)} total
                      </span>
                    </div>
                    <div className="mt-3 grid gap-2 sm:grid-cols-2">
                      <div className="rounded-xl border border-accent/30 bg-accent/10 px-3 py-2.5">
                        <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-accent">
                          Active Time
                        </p>
                        <p className="mt-1 text-lg font-semibold leading-none tracking-tight">
                          {formatUsageDuration(book.active_seconds)}
                        </p>
                        <p className="mt-1 text-[11px] text-white/50">
                          {formatUsageWords(book.active_words)} words
                        </p>
                      </div>
                      <div className="rounded-xl border border-line bg-black/40 px-3 py-2.5">
                        <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/50">
                          Passive Time
                        </p>
                        <p className="mt-1 text-lg font-semibold leading-none tracking-tight">
                          {formatUsageDuration(book.passive_seconds)}
                        </p>
                        <p className="mt-1 text-[11px] text-white/50">
                          {formatUsageWords(book.passive_words)} words
                        </p>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : !error ? (
        <p className="mt-8 text-xs text-white/40">No statistics available yet.</p>
      ) : null}

      <footer className="mt-auto pt-16 text-center text-[11px] text-white/25">
        Shaberu · active vs. passive listening and reading analytics.
      </footer>
    </main>
  );
}
