"use client";

import { useEffect, useState } from "react";

import { DownloadIcon } from "@/components/icons";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export function InstallPrompt({ compact = false }: { compact?: boolean }) {
  const [promptEvent, setPromptEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);

  useEffect(() => {
    const onBeforeInstall = (event: Event) => {
      event.preventDefault();
      setPromptEvent(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setPromptEvent(null);
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  if (installed || !promptEvent) return null;

  return (
    <button
      type="button"
      onClick={async () => {
        await promptEvent.prompt();
        await promptEvent.userChoice;
        setPromptEvent(null);
      }}
      className={
        compact
          ? "inline-flex items-center gap-2 rounded-full border border-accent/60 px-3 py-1.5 text-xs font-medium text-accent transition hover:bg-accent/10"
          : "inline-flex items-center gap-2 rounded-xl border border-line bg-black px-4 py-2.5 text-sm font-medium text-paper transition hover:border-accent/60 hover:text-accent"
      }
    >
      <DownloadIcon className="h-4 w-4" />
      Add to Home Screen
    </button>
  );
}
