"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import {
  BookIcon,
  ChartIcon,
  ChevronLeftIcon,
  HeadphonesIcon,
} from "@/components/icons";
import {
  errorMessage,
  getUsageDashboard,
  getUsageStatistics,
  listDocuments,
} from "@/lib/api";
import {
  aggregateUsageDashboard,
  aggregateUsageStatistics,
  formatUsageDuration,
  formatUsageWords,
  getUsageTimezoneOffsetMinutes,
  readLocalUsageSessions,
} from "@/lib/usage-analytics";
import type {
  UsageBreakdown,
  UsageDashboard,
  UsageStatistics,
} from "@/lib/types";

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
    <article className="min-w-0 rounded-2xl border border-line bg-white/[0.02] p-4">
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:justify-between sm:gap-2">
        <div className="min-w-0">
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

      <div className="mt-3 grid grid-cols-1 gap-2 min-[420px]:grid-cols-2 sm:grid-cols-2">
        <div className="min-w-0 rounded-xl border border-accent/30 bg-accent/10 px-3 py-2.5">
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
        <div className="min-w-0 rounded-xl border border-line bg-black/40 px-3 py-2.5">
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
  const [dashboard, setDashboard] = useState<UsageDashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const offset = getUsageTimezoneOffsetMinutes();
    const [statsResult, dashboardResult, docsResult] = await Promise.allSettled(
      [
        getUsageStatistics(offset),
        getUsageDashboard(offset),
        listDocuments(),
      ],
    );
    const docs = docsResult.status === "fulfilled" ? docsResult.value : [];
    const localSessions = readLocalUsageSessions();
    const failures: string[] = [];

    if (statsResult.status === "fulfilled") {
      setStats(statsResult.value);
    } else {
      setStats(
        aggregateUsageStatistics(localSessions, {
          documents: docs,
          tzOffsetMinutes: offset,
        }),
      );
      failures.push(errorMessage(statsResult.reason));
    }

    if (dashboardResult.status === "fulfilled") {
      setDashboard(dashboardResult.value);
    } else {
      setDashboard(
        aggregateUsageDashboard(localSessions, {
          documents: docs,
          tzOffsetMinutes: offset,
        }),
      );
      failures.push(errorMessage(dashboardResult.reason));
    }

    setError(
      failures.length > 0
        ? `Live statistics unavailable (${failures[0]}). Showing locally recorded activity.`
        : null,
    );
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-4 pb-24 pt-8 sm:px-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <Link
          href="/"
          className="inline-flex min-h-11 items-center gap-1.5 text-xs font-medium text-white/60 transition hover:text-accent"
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
        <div
          role="alert"
          className="mt-6 flex flex-col gap-3 rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-100/80 sm:flex-row sm:items-center sm:justify-between"
        >
          <span className="min-w-0 break-words">{error}</span>
          <button
            type="button"
            className="min-h-11 shrink-0 rounded-lg px-2 text-accent underline-offset-4 hover:underline"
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
          {dashboard && (
            <section
              aria-label="Weekly highlights and input"
              className="mt-8 grid gap-3 sm:grid-cols-2"
            >
              <article className="min-w-0 rounded-2xl border border-line bg-white/[0.02] p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold">
                      Today&apos;s Input vs. Previous Input
                    </h2>
                    <p className="mt-0.5 text-[11px] text-white/40">
                      Documents and words added by day
                    </p>
                  </div>
                  <ChartIcon className="h-4 w-4 shrink-0 text-accent" />
                </div>
                <div className="mt-4 grid grid-cols-1 gap-2 min-[420px]:grid-cols-2 sm:grid-cols-2">
                  <div className="min-w-0 rounded-xl border border-accent/25 bg-accent/10 px-3 py-2.5">
                    <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-accent">
                      Today
                    </p>
                    <p className="mt-1.5 text-2xl font-semibold leading-none tracking-tight">
                      {dashboard.today_input.today.documents}
                    </p>
                    <p className="mt-1 text-[11px] text-white/50">
                      {dashboard.today_input.today.documents === 1
                        ? "document"
                        : "documents"}
                    </p>
                    <p className="mt-1 text-[11px] text-white/60">
                      {dashboard.today_input.today.words.toLocaleString()}{" "}
                      words
                    </p>
                  </div>
                  <div className="min-w-0 rounded-xl border border-line bg-black/40 px-3 py-2.5">
                    <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
                      Previous days
                    </p>
                    <p className="mt-1.5 text-2xl font-semibold leading-none tracking-tight">
                      {dashboard.today_input.previous.documents}
                    </p>
                    <p className="mt-1 text-[11px] text-white/50">
                      {dashboard.today_input.previous.documents === 1
                        ? "document"
                        : "documents"}
                    </p>
                    <p className="mt-1 text-[11px] text-white/60">
                      {dashboard.today_input.previous.words.toLocaleString()}{" "}
                      words
                    </p>
                  </div>
                </div>
              </article>

              <article className="min-w-0 rounded-2xl border border-line bg-white/[0.02] p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold">
                      Highlight of the Week
                    </h2>
                    <p className="mt-0.5 text-[11px] text-white/40">
                      Most listening and reading time over the last 7 days
                    </p>
                  </div>
                  <HeadphonesIcon className="h-4 w-4 shrink-0 text-accent" />
                </div>
                {dashboard.highlight_of_week ? (
                  <Link
                    href={`/read/${dashboard.highlight_of_week.document_id}`}
                    className="mt-4 block rounded-xl border border-accent/30 bg-accent/10 px-3 py-3 transition hover:border-accent/60"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="line-clamp-2 min-w-0 text-sm font-semibold leading-snug">
                        {dashboard.highlight_of_week.title}
                      </p>
                      <span className="shrink-0 text-sm font-semibold text-accent">
                        {formatUsageDuration(
                          dashboard.highlight_of_week.total_seconds,
                        )}
                      </span>
                    </div>
                    <p className="mt-2 text-[11px] text-white/50">
                      Active{" "}
                      {formatUsageDuration(
                        dashboard.highlight_of_week.active_seconds,
                      )}{" "}
                      · Passive{" "}
                      {formatUsageDuration(
                        dashboard.highlight_of_week.passive_seconds,
                      )}
                    </p>
                  </Link>
                ) : (
                  <p className="mt-4 rounded-xl border border-dashed border-line px-3 py-4 text-xs text-white/40">
                    No listening or reading time in the last 7 days yet.
                  </p>
                )}
              </article>
            </section>
          )}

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
            <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between sm:gap-3">
              <div className="min-w-0">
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
                    className="min-w-0 rounded-2xl border border-line bg-white/[0.02] p-4"
                  >
                    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                      <Link
                        href={`/read/${book.document_id}`}
                        className="line-clamp-2 min-w-0 text-sm font-semibold leading-snug transition hover:text-accent"
                      >
                        {book.title}
                      </Link>
                      <span className="shrink-0 text-xs text-white/45">
                        {formatUsageDuration(book.total_seconds)} total
                      </span>
                    </div>
                    <div className="mt-3 grid grid-cols-1 gap-2 min-[420px]:grid-cols-2 sm:grid-cols-2">
                      <div className="min-w-0 rounded-xl border border-accent/30 bg-accent/10 px-3 py-2.5">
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
                      <div className="min-w-0 rounded-xl border border-line bg-black/40 px-3 py-2.5">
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
