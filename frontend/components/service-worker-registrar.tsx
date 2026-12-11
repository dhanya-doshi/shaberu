"use client";

import { useEffect } from "react";

export function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    const register = () => {
      navigator.serviceWorker
        .register("/sw.js", { updateViaCache: "none" })
        .then((registration) => {
          const promote = (worker: ServiceWorker | null) => {
            worker?.postMessage({ type: "SKIP_WAITING" });
          };

          // A new deployment may already be waiting in the background.
          promote(registration.waiting);

          registration.addEventListener("updatefound", () => {
            const installing = registration.installing;
            if (!installing) return;
            installing.addEventListener("statechange", () => {
              if (installing.state === "installed" && navigator.serviceWorker.controller) {
                // Never keep an old shell around once the new one is ready.
                promote(installing);
              }
            });
          });

          // Bypass the HTTP cache so Vercel's freshly published sw.js wins.
          void registration.update().catch(() => {
            // Offline refreshes are expected to fail here.
          });
        })
        .catch(() => {
          // Registration failures should never block reading.
        });
    };

    if (document.readyState === "complete") {
      register();
    } else {
      window.addEventListener("load", register, { once: true });
    }
  }, []);

  return null;
}
