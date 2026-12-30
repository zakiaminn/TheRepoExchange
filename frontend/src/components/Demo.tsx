"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { isAuthError } from "@supabase/supabase-js";
import { createClient } from "@/utils/supabase/client";
import { Turnstile, TURNSTILE_SITE_KEY } from "@/components/Turnstile";
import { DEMO, ERROR } from "@/lib/copy";
import { useSessionUser } from "@/lib/session";

const DemoOffer = createContext(false);

// what this tab last heard about demo accounts being on offer
let lastHeard = false;

// tells everything inside it whether demo accounts are on offer
export function DemoProvider({ offered, children }: { offered: boolean; children: ReactNode }) {
  useEffect(() => {
    lastHeard = offered;
  }, [offered]);
  return <DemoOffer.Provider value={offered}>{children}</DemoOffer.Provider>;
}

// the same for a page whose html is kept, where the server's answer would go out of date. it opens
// with what this tab last heard, and asks the ledger when there's a visitor to offer one to
export function KeptPageDemoProvider({ children }: { children: ReactNode }) {
  const visitor = useSessionUser() === null;
  const [offered, setOffered] = useState(() => lastHeard);

  useEffect(() => {
    if (!visitor) return;
    let current = true;
    const ask = async () => {
      try {
        const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/demo`);
        if (!res.ok) return;
        lastHeard = (await res.json()).available === true;
        if (current) setOffered(lastHeard);
      } catch {
        // the ledger can't be reached, so the last answer stays
      }
    };
    ask();
    return () => {
      current = false;
    };
  }, [visitor]);

  return <DemoOffer.Provider value={offered}>{children}</DemoOffer.Provider>;
}

// how long the bot check gets, in case cloudflare wants a click
const CHECK_MS = 30 * 1000;

function readable(error: unknown): string {
  switch (isAuthError(error) ? error.code : undefined) {
    case "anonymous_provider_disabled":
    case "signup_disabled":
      return DEMO.off;
    case "over_request_rate_limit":
      return DEMO.tooMany;
    case "captcha_failed":
      return ERROR.captcha;
    default:
      return DEMO.failed;
  }
}

// asks the ledger to buy a new account's first shares. if that fails the account is still
// good, it just opens with nothing but cash
async function buyFirstShares(accessToken: string) {
  try {
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/demo/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) console.error("[demo start]", res.status);
  } catch {
    console.error(ERROR.ledger);
  }
}

// opens a demo account and goes to `next`. <DemoButton> starts it and <DemoNote> says how it's
// going, so a page can put each where it fits
export function useDemo(next: string) {
  const offered = useContext(DemoOffer);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useRef<((token: string | null) => void) | null>(null);
  const supabase = createClient();

  // shows the bot check and waits for its token. without one the request still goes, and
  // supabase decides whether it was needed
  const botCheck = async () => {
    if (!TURNSTILE_SITE_KEY) return undefined;
    setChecking(true);
    const token = await new Promise<string | null>((resolve) => {
      answer.current = resolve;
      window.setTimeout(() => resolve(null), CHECK_MS);
    });
    setChecking(false);
    return token ?? undefined;
  };

  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      // another tab can have signed in since this page loaded
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        const { data, error } = await supabase.auth.signInAnonymously({
          options: { captchaToken: await botCheck() },
        });
        if (error) throw error;
        if (data.session) await buyFirstShares(data.session.access_token);
      }
      // the back button can bring this page back as it was, so it's loaded again
      window.addEventListener("pageshow", () => window.location.reload(), { once: true });
      window.location.assign(next);
    } catch (e) {
      setError(readable(e));
      setBusy(false);
    }
  };

  return { offered, busy, checking, error, open, onToken: (token: string | null) => answer.current?.(token) };
}

type Demo = ReturnType<typeof useDemo>;

export function DemoButton({ demo, className = "" }: { demo: Demo; className?: string }) {
  if (!demo.offered) return null;
  return (
    <button type="button" onClick={demo.open} disabled={demo.busy} className={`ctl ${className}`}>
      {demo.busy ? DEMO.opening : DEMO.open}
    </button>
  );
}

// the line under the button: what a demo account is, or what went wrong. the bot check shows
// here if it needs a click
export function DemoNote({ demo, className = "" }: { demo: Demo; className?: string }) {
  if (!demo.offered) return null;
  return (
    <div className={`text-[12px] leading-relaxed ${className}`}>
      {demo.checking && <Turnstile onToken={demo.onToken} resetKey={0} />}
      <p role="status" className={demo.error ? "text-neg" : "text-ink-3"}>{demo.error ?? DEMO.note}</p>
    </div>
  );
}
