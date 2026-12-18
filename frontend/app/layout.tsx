import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import { AppearanceProvider } from "@/components/appearance-provider";
import { AuthModal } from "@/components/auth-modal";
import { AuthProvider } from "@/components/auth-provider";
import { MiniPlayer } from "@/components/mini-player";
import { OnboardingProvider } from "@/components/onboarding";
import { PlaybackProvider } from "@/components/playback-provider";
import { PlaybackQueueDrawer } from "@/components/playback-queue-drawer";
import { ReportIssueModalHost } from "@/components/report-issue";
import { ServiceWorkerRegistrar } from "@/components/service-worker-registrar";
import { VoiceFan } from "@/components/voice-fan";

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
  themeColor: "#141310",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

const APPEARANCE_BOOTSTRAP = `(function(){try{var raw=window.localStorage.getItem("shaberu.appearance");if(!raw)return;var s=JSON.parse(raw);var root=document.documentElement;if(s&&(s.theme==="warm"||s.theme==="black-blue")){root.dataset.theme=s.theme;}if(s&&typeof s.cursorColor==="string"&&/^#[0-9a-fA-F]{6}$/.test(s.cursorColor)){root.style.setProperty("--reader-cursor",s.cursorColor);}}catch(e){}})();`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="bg-black" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link
          rel="preconnect"
          href="https://fonts.gstatic.com"
          crossOrigin="anonymous"
        />
        {/* eslint-disable-next-line @next/next/no-page-custom-font */}
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible:ital,wght@0,400;0,700;1,400&family=Commissioner:wght@400;500;600&family=Inter:wght@400;600;700&family=JetBrains+Mono:wght@400;600;700&family=Literata:ital,wght@0,400;0,600;0,700;1,400&family=Merriweather:wght@400;700&family=Source+Code+Pro:wght@500&family=Source+Serif+4:ital,wght@0,400;0,600;1,400&display=swap"
        />
        <script dangerouslySetInnerHTML={{ __html: APPEARANCE_BOOTSTRAP }} />
      </head>
      <body className="min-h-screen bg-black font-sans text-paper antialiased">
        <AppearanceProvider>
          <AuthProvider>
            <PlaybackProvider>
              <OnboardingProvider>
                <ServiceWorkerRegistrar />
                {children}
                <MiniPlayer />
                <VoiceFan />
                <PlaybackQueueDrawer />
                <AuthModal />
                <ReportIssueModalHost />
              </OnboardingProvider>
            </PlaybackProvider>
          </AuthProvider>
        </AppearanceProvider>
      </body>
    </html>
  );
}
