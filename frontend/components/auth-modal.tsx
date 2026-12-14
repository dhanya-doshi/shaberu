"use client";

import { useEffect, useState, type FormEvent } from "react";

import { useAuth } from "@/components/auth-provider";
import { XIcon } from "@/components/icons";

export function AuthModal() {
  const {
    configured,
    isModalOpen,
    closeAuthModal,
    user,
    signIn,
    signUp,
    signInWithGoogle,
    signOut,
  } = useAuth();

  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  useEffect(() => {
    if (!isModalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeAuthModal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isModalOpen, closeAuthModal]);

  useEffect(() => {
    if (!isModalOpen) {
      setError(null);
      setInfo(null);
      setPassword("");
      setBusy(false);
    }
  }, [isModalOpen]);

  if (!isModalOpen) return null;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      if (mode === "signin") {
        await signIn(email.trim(), password);
        closeAuthModal();
      } else {
        const notice = await signUp(email.trim(), password);
        if (notice) {
          setInfo(notice);
        } else {
          closeAuthModal();
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Authentication failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleGoogle = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInWithGoogle();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Google sign-in failed.");
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    setError(null);
    try {
      await signOut();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Sign out failed.");
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 backdrop-blur-sm sm:items-center">
      <button
        type="button"
        aria-label="Close sign in"
        className="absolute inset-0 cursor-default"
        onClick={closeAuthModal}
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-title"
        className="relative w-full max-w-md rounded-3xl border border-line bg-[#0a0a0a] p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-[11px] uppercase tracking-[0.24em] text-accent">
              Shaberu account
            </p>
            <h2 id="auth-title" className="mt-2 text-xl font-semibold tracking-tight">
              {user ? "You’re signed in" : mode === "signin" ? "Welcome back" : "Create an account"}
            </h2>
          </div>
          <button
            type="button"
            className="rounded-full p-1 text-white/50 transition hover:text-white"
            onClick={closeAuthModal}
            aria-label="Close"
          >
            <XIcon className="h-5 w-5" />
          </button>
        </div>

        {!configured ? (
          <div className="mt-6 space-y-3 text-sm text-white/60">
            <p>
              Accounts are not configured on this deployment, but nothing is lost:
              Shaberu keeps your library on this device in guest mode.
            </p>
            <p className="text-xs text-white/40">
              Add <code className="text-white/70">NEXT_PUBLIC_SUPABASE_URL</code> and{" "}
              <code className="text-white/70">NEXT_PUBLIC_SUPABASE_ANON_KEY</code> to
              enable email and Google sign-in.
            </p>
          </div>
        ) : user ? (
          <div className="mt-6 space-y-4">
            <div className="rounded-2xl border border-line bg-white/[0.02] px-4 py-3">
              <p className="text-xs uppercase tracking-[0.18em] text-white/35">Signed in as</p>
              <p className="mt-1 truncate text-sm font-medium">{user.email ?? "Google account"}</p>
            </div>
            <p className="text-xs text-white/45">
              Your guest library was moved onto this account automatically.
            </p>
            <button
              type="button"
              className="btn-ghost w-full"
              onClick={handleSignOut}
              disabled={busy}
            >
              {busy ? "Signing out…" : "Sign out"}
            </button>
          </div>
        ) : (
          <>
            <div className="mt-5 grid grid-cols-2 rounded-xl border border-line p-1 text-xs">
              {(["signin", "signup"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  className={`rounded-lg px-3 py-2 font-medium transition ${
                    mode === tab ? "bg-white/10 text-white" : "text-white/45 hover:text-white/75"
                  }`}
                  onClick={() => {
                    setMode(tab);
                    setError(null);
                    setInfo(null);
                  }}
                >
                  {tab === "signin" ? "Sign in" : "Sign up"}
                </button>
              ))}
            </div>

            <form className="mt-5 space-y-3" onSubmit={handleSubmit}>
              <label className="block">
                <span className="text-xs text-white/50">Email</span>
                <input
                  className="input mt-1"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <label className="block">
                <span className="text-xs text-white/50">Password</span>
                <input
                  className="input mt-1"
                  type="password"
                  autoComplete={mode === "signin" ? "current-password" : "new-password"}
                  minLength={6}
                  required
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <button type="submit" className="btn-primary w-full" disabled={busy}>
                {busy ? "Working…" : mode === "signin" ? "Sign in" : "Create account"}
              </button>
            </form>

            <div className="my-5 flex items-center gap-3 text-[11px] uppercase tracking-[0.18em] text-white/25">
              <span className="h-px flex-1 bg-line" />
              or
              <span className="h-px flex-1 bg-line" />
            </div>

            <button type="button" className="btn-ghost w-full" onClick={handleGoogle} disabled={busy}>
              Continue with Google
            </button>

            <p className="mt-4 text-center text-[11px] leading-relaxed text-white/35">
              Keep using Shaberu as a guest. Sign in whenever you want your library
              on every device.
            </p>
          </>
        )}

        {error && (
          <p className="mt-4 rounded-xl border border-red-400/30 bg-red-400/10 px-4 py-3 text-xs text-red-200">
            {error}
          </p>
        )}
        {info && (
          <p className="mt-4 rounded-xl border border-accent/30 bg-accent/5 px-4 py-3 text-xs text-accent">
            {info}
          </p>
        )}
      </section>
    </div>
  );
}
