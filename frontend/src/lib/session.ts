import { useEffect, useSyncExternalStore } from "react";
import type { User } from "@supabase/supabase-js";
import { createClient } from "@/utils/supabase/client";

// who the saved session belongs to: null for a visitor, undefined until it's been read
let user: User | null | undefined;
let listening = false;
const listeners = new Set<() => void>();

// supabase answers straight away from the saved session, renewed first if its token ran out, then
// again on sign-in, sign-out, token refresh and name changes, in this tab or another one
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!listening) {
    listening = true;
    createClient().auth.onAuthStateChange((_event, session) => {
      user = session?.user ?? null;
      listeners.forEach((changed) => changed());
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

// who the saved session belongs to, for deciding what to draw. it's undefined on the server and
// while the page hydrates, and known from the first render on later pages
export function useSessionUser(): User | null | undefined {
  return useSyncExternalStore(subscribe, () => user, () => undefined);
}

// the same for a page with someone's own data on it. the ledger checks the token itself, so the
// page can ask for that data straight away, while supabase is asked about the session
export function useAccountUser(): User | null | undefined {
  const current = useSessionUser();
  const id = current?.id;
  useEffect(() => {
    if (id) checkSession();
  }, [id]);
  return current;
}

// for a page that needs an account: goes to `signIn` when that's set, and again if the back button
// brings the page back as it was
export function useSignInRedirect(signIn: string | null) {
  useEffect(() => {
    if (signIn === null) return;
    window.location.href = signIn;
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.replace(signIn);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [signIn]);
}

// what the site shows of a user
const shown = (u: User) =>
  JSON.stringify(
    [u.email, u.new_email, u.is_anonymous, u.user_metadata?.first_name, u.user_metadata?.last_name].map((v) => v || null)
  );

let checking = false;

// asks supabase whether the saved session still holds, since the ledger answers reads until the
// token expires, even after signing out on another device or deleting the account. a session that's
// refused or has old details is renewed, and supabase's client signs out when that's refused too.
// if supabase can't be reached, nothing changes
export async function checkSession() {
  if (checking) return;
  checking = true;
  try {
    const { auth } = createClient();
    const { data: { session } } = await auth.getSession();
    if (!session) return;
    // without a token of its own, getUser() makes every getSession() wait until it's done
    const { data, error } = await auth.getUser(session.access_token);
    const refused = error?.status === 401 || error?.status === 403;
    if (refused || (data.user && shown(data.user) !== shown(session.user))) await auth.refreshSession();
  } finally {
    checking = false;
  }
}

// asks the ledger for something only the signed-in person can read. getSession() renews an expired
// token first. it's null if someone else has signed in by the time the answer is here
export async function readLedger(path: string) {
  const { data: { session } } = await createClient().auth.getSession();
  if (!session) throw new Error("no session");
  const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}${path}`, {
    headers: { Authorization: `Bearer ${session.access_token}` },
  });
  const body = await res.json();
  return user?.id === session.user.id ? { ok: res.ok, body } : null;
}
