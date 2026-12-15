import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import { AuthModal } from "@/components/auth-modal";
import { AuthProvider } from "@/components/auth-provider";
import { MiniPlayer } from "@/components/mini-player";
import { PlaybackProvider } from "@/components/playback-provider";
import { ServiceWorkerRegistrar } from "@/components/service-worker-registrar";

import "./globals.css";

export const metadata: Metadata = {
  title: "Shaberu (喋る)",
  description:
    "Read less, remember more. Upload books and articles, listen with lock-screen controls, and study with an AI companion.",
  applicationName: "Shaberu",
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Shaberu",
  },
  icons: {
    icon: "/icons/icon-192.png",
    apple: "/icons/icon-192.png",
  },
};

export const viewport: Viewport = {
  themeColor: "#000000",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="bg-black">
      <body className="min-h-screen bg-black font-sans text-paper antialiased">
        <AuthProvider>
          <PlaybackProvider>
            <ServiceWorkerRegistrar />
            {children}
            <MiniPlayer />
            <AuthModal />
          </PlaybackProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
