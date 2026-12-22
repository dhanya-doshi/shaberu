"use client";

import type { Session, User } from "@supabase/supabase-js";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { claimDocuments } from "@/lib/api";
import { ensureGuestId, setAuthUserId } from "@/lib/identity";
import { clearLibraryCache } from "@/lib/library-cache";
import { getSupabaseClient, isAuthConfigured } from "@/lib/supabase";

export const LIBRARY_CHANGED_EVENT = "shaberu:library-changed";

interface AuthContextValue {
  configured: boolean;
  loading: boolean;
  user: User | null;
  session: Session | null;
  isModalOpen: boolean;
  openAuthModal: () => void;
  closeAuthModal: () => void;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string) => Promise<string | null>;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function notifyLibraryChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
  }
}

function requireClient() {
  const client = getSupabaseClient();
  if (!client) {
    throw new Error(
      "Accounts are not configured on this deployment. Keep using Shaberu as a guest.",
    );
  }
  return client;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(isAuthConfigured);
  const [isModalOpen, setModalOpen] = useState(false);

  const applySession = useCallback(
    async (
      next: Session | null,
      options?: { claimGuest?: boolean; clearLibrary?: boolean },
    ) => {
      setSession(next);
      setUser(next?.user ?? null);
      setAuthUserId(next?.user?.id ?? null);

      // Sign-out / account switch: the previous account's library must never
      // be re-painted from the local cache (or preserved by the empty-response
      // guard) after identity changes. A fresh fetch repaints the correct
      // shelf — guest documents when signed out, the new user's when signed in.
      if (options?.clearLibrary) clearLibraryCache();

      if (options?.claimGuest && next?.user) {
        try {
          const result = await claimDocuments();
          if (result.claimed > 0) {
            console.info(`[shaberu] migrated ${result.claimed} guest document(s)`);
          }
        } catch (cause) {
          // Migration is best-effort; the signed-in user must still get in.
          console.warn("[shaberu] could not migrate guest documents", cause);
        }
      }

      notifyLibraryChanged();
    },
    [],
  );

  useEffect(() => {
    ensureGuestId();
    const client = getSupabaseClient();
    if (!client) {
      setLoading(false);
      return;
    }

    let active = true;
    client.auth
      .getSession()
      .then(({ data }) => {
        if (!active) return;
        void applySession(data.session);
      })
      .catch((cause) => {
        console.warn("[shaberu] could not restore session", cause);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    const { data } = client.auth.onAuthStateChange((event, next) => {
      if (!active) return;
      // Only a fresh sign-in needs guest documents migrated. Token refreshes
      // are frequent and must stay side-effect free. A sign-out (explicit or
      // from another tab) drops the cached library so the previous account's
      // documents never flash back under the guest shelf.
      void applySession(next, {
        claimGuest: event === "SIGNED_IN" && Boolean(next),
        clearLibrary: event === "SIGNED_OUT",
      });
      setLoading(false);
    });

    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, [applySession]);

  const signIn = useCallback(async (email: string, password: string) => {
    const client = requireClient();
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw new Error(error.message);
  }, []);

  const signUp = useCallback(async (email: string, password: string) => {
    const client = requireClient();
    const { data, error } = await client.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: window.location.origin },
    });
    if (error) throw new Error(error.message);
    if (!data.session) {
      return "Check your inbox to confirm your email, then sign in.";
    }
    return null;
  }, []);

  const signInWithGoogle = useCallback(async () => {
    const client = requireClient();
    const { error } = await client.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: window.location.origin },
    });
    if (error) throw new Error(error.message);
  }, []);

  const signOut = useCallback(async () => {
    const client = requireClient();
    const { error } = await client.auth.signOut();
    if (error) throw new Error(error.message);
    await applySession(null, { clearLibrary: true });
    setModalOpen(false);
  }, [applySession]);

  const openAuthModal = useCallback(() => setModalOpen(true), []);
  const closeAuthModal = useCallback(() => setModalOpen(false), []);

  const value = useMemo<AuthContextValue>(
    () => ({
      configured: isAuthConfigured,
      loading,
      user,
      session,
      isModalOpen,
      openAuthModal,
      closeAuthModal,
      signIn,
      signUp,
      signInWithGoogle,
      signOut,
    }),
    [
      loading,
      user,
      session,
      isModalOpen,
      openAuthModal,
      closeAuthModal,
      signIn,
      signUp,
      signInWithGoogle,
      signOut,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used inside <AuthProvider>.");
  }
  return context;
}
