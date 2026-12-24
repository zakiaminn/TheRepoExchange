"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePrefersDark } from "@/lib/usePrefersDark";

type GoogleId = {
  initialize: (options: Record<string, unknown>) => void;
  renderButton: (el: HTMLElement, options: Record<string, unknown>) => void;
};

declare global {
  interface Window {
    google?: { accounts?: { id?: GoogleId } };
  }
}

const GOOGLE_CLIENT_ID = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID ?? "";
const MAX_WIDTH = 400;

// google's signed token, and the one-time value supabase checks it against
export type GoogleCredential = { token: string; nonce: string };

// gets each token google returns. set by whichever button is on the page
let receive: ((credential: GoogleCredential) => void) | null = null;

function loadScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      s.remove();
      reject(new Error("google's sign-in script didn't load"));
    };
    document.head.appendChild(s);
  });
}

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

// loads google's script and sets it up once per page load. google gets the hash of the
// nonce, and supabase gets the nonce itself
let setup: Promise<GoogleId> | null = null;
function loadGoogle(): Promise<GoogleId> {
  setup ??= (async () => {
    await loadScript();
    const id = window.google?.accounts?.id;
    if (!id) throw new Error("google's sign-in script didn't start");
    const nonce = crypto.randomUUID();
    id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      nonce: await sha256(nonce),
      callback: ({ credential }: { credential: string }) => receive?.({ token: credential, nonce }),
    });
    return id;
  })().catch((e) => {
    setup = null;
    throw e;
  });
  return setup;
}

// google's own sign-in button, which signs in from this site's address in a popup. shows
// `fallback` without a client id, or when the script is blocked
export function GoogleButton({
  onCredential,
  fallback,
}: {
  onCredential: (credential: GoogleCredential) => void;
  fallback: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const handler = useRef(onCredential);
  const [failed, setFailed] = useState(!GOOGLE_CLIENT_ID);
  const dark = usePrefersDark();

  useEffect(() => {
    handler.current = onCredential;
  });

  useEffect(() => {
    const mine = (credential: GoogleCredential) => handler.current(credential);
    receive = mine;
    return () => {
      if (receive === mine) receive = null;
    };
  }, []);

  // google takes the width in pixels, so the button is drawn again when the column changes
  useEffect(() => {
    if (failed) return;
    let alive = true;
    let observer: ResizeObserver | null = null;
    loadGoogle()
      .then((id) => {
        const el = box.current;
        if (!alive || !el) return;
        let drawn = 0;
        observer = new ResizeObserver(() => {
          const width = Math.min(MAX_WIDTH, Math.floor(el.clientWidth));
          if (width === 0 || width === drawn) return;
          drawn = width;
          el.replaceChildren();
          id.renderButton(el, {
            theme: dark ? "filled_black" : "outline",
            shape: "pill",
            size: "large",
            text: "continue_with",
            logo_alignment: "center",
            locale: "en",
            width,
          });
        });
        observer.observe(el);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      observer?.disconnect();
    };
  }, [dark, failed]);

  if (failed) return fallback;
  // contain-inline-size lets the column get narrower than the button already drawn in it.
  // the light scheme keeps google's iframe see-through in dark mode, where it would
  // otherwise get a white box behind it
  return <div ref={box} className="flex h-11 items-center justify-center contain-inline-size scheme-light" />;
}
