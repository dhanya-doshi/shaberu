"use client";

import { useAuth } from "@/components/auth-provider";

export function AuthButton() {
  const { configured, loading, user, openAuthModal } = useAuth();

  if (loading) {
    return <span className="h-9 w-20 animate-pulse rounded-xl border border-line" />;
  }

  const label = user?.email ? user.email.split("@")[0] : "Sign in";
  const initial = (user?.email ?? "G").slice(0, 1).toUpperCase();

  return (
    <button
      type="button"
      onClick={openAuthModal}
      className="inline-flex h-9 items-center gap-2 rounded-xl border border-line px-3 text-xs font-medium text-white/70 transition hover:border-accent/60 hover:text-white"
      title={configured ? (user?.email ?? "Sign in") : "Guest mode"}
    >
      {user ? (
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent/20 text-[10px] font-semibold text-accent">
          {initial}
        </span>
      ) : (
        <span className="h-2 w-2 rounded-full bg-white/30" />
      )}
      <span className="max-w-[9rem] truncate">{user ? label : "Sign in"}</span>
    </button>
  );
}
