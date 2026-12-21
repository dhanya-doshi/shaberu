import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim();
const supabaseAnonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "").trim();

/** Accounts are optional: without env vars the app stays in guest mode. */
export const isAuthConfigured = Boolean(supabaseUrl && supabaseAnonKey);

let client: SupabaseClient | null = null;

/**
 * Lazily create the browser client so builds and guests never need the
 * keys, and so localStorage is only touched in the browser.
 */
export function getSupabaseClient(): SupabaseClient | null {
  if (!isAuthConfigured) return null;
  if (!client) {
    client = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        // PKCE (the Supabase default, set explicitly) pairs with the
        // full-page-redirect OAuth flow used by signInWithGoogle. Under
        // COOP: same-origin a popup would be blocked, so the redirect flow +
        // PKCE code exchange is the only reliable path.
        flowType: "pkce",
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        storage: typeof window === "undefined" ? undefined : window.localStorage,
      },
    });
  }
  return client;
}
