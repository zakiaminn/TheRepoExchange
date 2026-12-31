import { useEffect, useSyncExternalStore } from "react";
import { stringFromBase64URL } from "@supabase/ssr";
import type { Session, User } from "@supabase/supabase-js";

// a token this close to running out gets renewed before it's used. supabase's client does the same
const RENEW_MS = 90 * 1000;

// the fewest characters a new password can have. supabase has a setting of its own for this
export const MIN_PASSWORD = 8;

// every cookie that supabase's client has saved
function sessionCookies(): Map<string, string> {
  const pairs = document.cookie.split("; ").map((c): [string, string] => {
    const at = c.indexOf("=");
    return [c.slice(0, at), c.slice(at + 1)];
  });
  return new Map(pairs.filter(([name]) => name.startsWith("sb-") && name.includes("-auth-token")));
}

// whether supabase's client has something to look at: a saved session, or a link from a confirmation
// email, which comes with a code in the address that goes with one in a cookie
function hasSavedSession(): boolean {
  const names = [...sessionCookies().keys()];
  return names.some((name) => !name.endsWith("-code-verifier") || new URLSearchParams(window.location.search).has("code"));
}

// the saved session if its token still works. it's null when supabase's client has to say, because
// the token has to be renewed or the cookies can't be read here
function savedSession(): Session | null {
  // the session is in one cookie named after the project, or in numbered parts if it's long
  const name = `sb-${new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split(".")[0]}-auth-token`;
  const cookies = sessionCookies();
  let saved = cookies.get(name) ?? "";
  for (let i = 0; cookies.has(`${name}.${i}`); i++) saved += cookies.get(`${name}.${i}`);
  if (!saved.startsWith("base64-")) return null;
  try {
    const session: Session = JSON.parse(stringFromBase64URL(saved.slice("base64-".length)));
    const works = session.access_token && session.user && (session.expires_at ?? 0) * 1000 - Date.now() > RENEW_MS;
    return works ? session : null;
  } catch {
    return null;
  }
}

// who the saved session belongs to: null for a visitor, undefined until it's known
let user: User | null | undefined;
const listeners = new Set<() => void>();

function setUser(next: User | null) {
  user = next;
  listeners.forEach((changed) => changed());
}

// supabase's client, in a file of its own because a visitor who only reads doesn't need it. from
// then on it says who's signed in: straight away, renewed first if the token ran out, then again on
// sign-in, sign-out, token refresh and name changes, in this tab or another one. if the file can't
// be loaded, the next call tries again
type Auth = ReturnType<typeof import("@/utils/supabase/client").createClient>["auth"];
let auth: Promise<Auth> | null = null;
export function getAuth(): Promise<Auth> {
  auth ??= import("@/utils/supabase/client").then(
    ({ createClient }) => {
      const client = createClient().auth;
      client.onAuthStateChange((_event, session) => setUser(session?.user ?? null));
      return client;
    },
    () => {
      auth = null;
      throw new Error("sign-in code didn't load");
    }
  );
  return auth;
}

// supabase's code for what went wrong, if it gave one
export const authErrorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

// gets supabase's client ahead of a click that needs it
export const warmAuth = () => {
  getAuth().catch(() => {});
};

// reads the cookies as soon as this file is here, before react has drawn anything. a visitor's page
// looks again when they change or the page is shown again, since signing in from another tab sets them
if (typeof document !== "undefined") {
  const look = () => {
    if (hasSavedSession()) warmAuth();
    else if (!auth) setUser(null);
  };
  user = savedSession()?.user;
  look();
  window.cookieStore?.addEventListener("change", look);
  window.addEventListener("focus", look);
  document.addEventListener("visibilitychange", look);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// who the saved session belongs to, for deciding what to draw. it's undefined on the server and
// while the page hydrates, and known from the first render on later pages
export function useSessionUser(): User | null | undefined {
  return useSyncExternalStore(subscribe, () => user, () => undefined);
}

// the saved session, for a request that needs its token. an expired token is renewed first
export async function getSession(): Promise<Session | null> {
  if (!hasSavedSession()) return null;
  return savedSession() ?? (await (await getAuth()).getSession()).data.session;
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
    const auth = await getAuth();
    const { data: { session } } = await auth.getSession();
    if (!session) return;
    // without a token of its own, getUser() makes every getSession() wait until it's done
    const { data, error } = await auth.getUser(session.access_token);
    const refused = error?.status === 401 || error?.status === 403;
    if (refused || (data.user && shown(data.user) !== shown(session.user))) await auth.refreshSession();
  } catch {
    // supabase's client didn't load
  } finally {
    checking = false;
  }
}

// asks the ledger for something only the signed-in person can read. it's null if someone else has
// signed in by the time the answer is here
export async function readLedger(path: string) {
  const session = await getSession();
  if (!session) throw new Error("no session");
  const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}${path}`, {
    headers: { Authorization: `Bearer ${session.access_token}` },
  });
  const body = await res.json();
  return user?.id === session.user.id ? { ok: res.ok, body } : null;
}
