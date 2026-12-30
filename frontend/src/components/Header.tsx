"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname, useRouter } from "next/navigation";
import { Wordmark } from "@/components/Logo";
import { DemoSignOut } from "@/components/DemoSignOut";
import { Toast, type ToastMessage } from "@/components/Toast";
import { getListings } from "@/lib/listings";
import { getAuth, useSessionUser } from "@/lib/session";
import { isDemo } from "@/lib/demo";
import { NAV, STATE, AUTH, DEMO, ERROR } from "@/lib/copy";

type TickerSuggestion = { ticker: string; category: string };

// which repos are listed changes once an hour at most, so the search can use a copy that old
const SEARCH_MS = 60 * 60 * 1000;
// how long Enter waits for the list when it's pressed before the list is here
const ENTER_MS = 1500;

// up to seven listings with the text anywhere in them, so "react" surfaces facebook/react as
// well as react/react
function matching(tickers: TickerSuggestion[] | null, text: string): TickerSuggestion[] {
  if (!tickers || text.trim().length === 0) return [];
  return tickers.filter((t) => t.ticker.toLowerCase().includes(text.toLowerCase())).slice(0, 7);
}

// the top bar on every logged-in page: wordmark, search, nav and the account menu. it
// returns null when there's no session, since the landing page brings its own nav
export function Header() {
  // the header lives in the root layout and only mounts once per page load, so it follows the
  // session instead of asking for it once
  const user = useSessionUser();
  const demo = isDemo(user);
  const [leaving, setLeaving] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [message, setMessage] = useState<ToastMessage>(null);

  const [query, setQuery] = useState("");
  const [showSuggestions, setShowSuggestions] = useState(false);
  // which suggestion the arrow keys are on; -1 means none, and Enter falls
  // back to the first match
  const [active, setActive] = useState(-1);
  const [tickers, setTickers] = useState<TickerSuggestion[] | null>(null); // null until they're loaded

  const pathname = usePathname();
  const router = useRouter();

  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const submits = useRef(0);

  // loads the autocomplete index when the search gets focus, from the page's own copy of the
  // listings if it has one. filtering client-side means typing doesn't hit the api on every
  // keystroke
  const loadTickers = async (): Promise<TickerSuggestion[] | null> => {
    try {
      const flat = Object.entries(await getListings(SEARCH_MS)).flatMap(([category, repos]) =>
        repos.map((r) => ({ ticker: r.ticker, category }))
      );
      setTickers(flat);
      return flat;
    } catch {
      // no autocomplete; typing owner/repo directly still works
      setTickers((t) => t ?? []);
      return null;
    }
  };

  // dismiss the account menu and the suggestion list on any outside click
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) setShowSuggestions(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  // "/" focuses search and Escape leaves it
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement;
      const typing = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
      if (e.key === "/" && !typing) {
        e.preventDefault();
        inputRef.current?.focus();
      }
      if (e.key === "Escape") {
        setShowSuggestions(false);
        inputRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const suggestions = matching(tickers, query);

  const goTo = (ticker: string) => {
    const [o, r] = ticker.split("/");
    setQuery("");
    setShowSuggestions(false);
    setMobileOpen(false);
    router.push(`/asset/${o.toLowerCase()}/${r.toLowerCase()}`);
  };

  const onSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const submit = ++submits.current;
    let found = suggestions;
    if (tickers === null) {
      const timeout = new Promise<null>((resolve) => window.setTimeout(resolve, ENTER_MS, null));
      found = matching(await Promise.race([loadTickers(), timeout]), query);
      // Enter was pressed again, or the search was changed or left in the meantime
      const input = inputRef.current;
      if (submit !== submits.current || input?.value !== query || document.activeElement !== input) return;
    }
    if (found.length > 0) return goTo(found[Math.max(0, active)].ticker);
    if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(query.trim())) goTo(query.trim());
  };

  const signOut = async () => {
    if (demo) return setLeaving(true);
    try {
      await (await getAuth()).signOut();
      window.location.href = "/login";
    } catch {
      setMessage({ text: ERROR.signOut, type: "error" });
    }
  };

  // visitors get a bar on the pages they can read without an account. the landing page has
  // its own, and the other pages need an account
  const publicPage = pathname === "/listings" || pathname.startsWith("/asset/");
  if (pathname === "/login" || user === undefined || (!user && !publicPage)) return null;

  let initials = "-";
  let displayName = "Account";
  if (demo) {
    initials = "D";
    displayName = DEMO.name;
  } else if (user?.user_metadata) {
    const first = user.user_metadata.first_name || "";
    const last = user.user_metadata.last_name || "";
    if (first && last) {
      initials = `${first[0]}${last[0]}`.toUpperCase();
      displayName = `${first} ${last}`;
    } else if (user.email) {
      initials = user.email[0].toUpperCase();
      displayName = user.email.split("@")[0];
    }
  }

  const search = (
    <form ref={searchRef} onSubmit={onSearch} className="relative w-full" role="search">
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(-1);
          setShowSuggestions(true);
        }}
        onFocus={() => {
          setShowSuggestions(true);
          loadTickers();
        }}
        onKeyDown={(e) => {
          if (!suggestions.length) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const step = e.key === "ArrowDown" ? 1 : -1;
            setActive((i) => (i + step + suggestions.length) % suggestions.length);
          }
        }}
        role="combobox"
        aria-expanded={showSuggestions && suggestions.length > 0}
        aria-controls="search-suggestions"
        aria-activedescendant={active >= 0 ? `suggestion-${active}` : undefined}
        placeholder={NAV.search}
        aria-label={NAV.search}
        className="field h-9 pr-9 pointer-fine:text-[13px]"
      />
      {/* the slash hint disappears the moment the field has focus or content */}
      {query.length === 0 && (
        <span className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 items-center justify-center border border-rule-2 px-1.5 py-0.5 text-[10px] text-ink-3 md:flex">
          /
        </span>
      )}
      {showSuggestions && tickers && query.trim().length > 0 && (
        <div id="search-suggestions" role="listbox" className="absolute left-0 right-0 top-full z-50 mt-1 max-h-72 overflow-y-auto border border-rule-2 bg-paper">
          {suggestions.length === 0 ? (
            <div className="px-3 py-2.5 text-xs text-ink-3">{STATE.noSuggestions}</div>
          ) : (
            // no transition on the highlight, so it keeps up with fast arrowing
            suggestions.map((s, i) => (
              <button
                key={s.ticker}
                id={`suggestion-${i}`}
                role="option"
                aria-selected={i === active}
                type="button"
                tabIndex={-1}
                onClick={() => goTo(s.ticker)}
                onMouseMove={() => setActive(i)}
                className={`flex w-full items-center justify-between gap-3 border-b border-rule px-3 py-2 text-left last:border-b-0 ${
                  i === active ? "bg-paper-2" : ""
                }`}
              >
                <span className="truncate text-[13px] text-ink">{s.ticker}</span>
                <span className="label shrink-0 text-[10px]">{s.category}</span>
              </button>
            ))
          )}
        </div>
      )}
    </form>
  );

  if (!user) {
    return (
      <header className="sticky top-0 z-40 border-b border-rule bg-[var(--paper)]/92 backdrop-blur-md [view-transition-name:site-header]">
        <div className="mx-auto flex h-14 max-w-[76rem] items-center gap-5 px-5 sm:px-8">
          <Link href="/" className="shrink-0" aria-label="TRX, The Repo Exchange">
            <Wordmark size="md" showName="wide" />
          </Link>
          <div className="ml-auto hidden max-w-sm flex-1 md:block">{search}</div>
          <div className="ml-auto flex shrink-0 items-center gap-2 md:ml-0">
            <Link
              href={`/login?next=${encodeURIComponent(pathname)}`}
              className="hidden px-3 py-2 text-[13px] text-ink-2 sig sm:block"
            >
              {AUTH.signIn}
            </Link>
            <Link href="/login?mode=signup" className="ctl ctl-primary ctl-sm">
              {AUTH.signUp}
            </Link>
          </div>
        </div>
      </header>
    );
  }

  return (
    // named so a navigation leaves the bar in place instead of fading it out
    // and back in with the rest of the page
    <header className="sticky top-0 z-40 border-b border-rule bg-[var(--paper)]/92 backdrop-blur-md [view-transition-name:site-header]">
      <div className="mx-auto flex h-14 max-w-[76rem] items-center gap-5 px-5 sm:px-8">
        <Link href="/" className="shrink-0" aria-label="TRX, The Repo Exchange">
          <Wordmark size="md" showName="wide" />
        </Link>

        <div className="ml-auto hidden max-w-sm flex-1 md:block">{search}</div>

        <nav className="hidden shrink-0 items-center gap-1 md:flex">
          <Link
            href="/portfolio"
            className={`px-3 py-2 text-[13px] sig ${
              pathname === "/portfolio" ? "text-ink" : "text-ink-2"
            }`}
          >
            {NAV.positions}
          </Link>
          <Link
            href="/calls"
            className={`px-3 py-2 text-[13px] sig ${
              pathname === "/calls" ? "text-ink" : "text-ink-2"
            }`}
          >
            {NAV.calls}
          </Link>
        </nav>

        <div ref={menuRef} className="relative hidden shrink-0 md:block">
          <button
            onClick={() => setMenuOpen(!menuOpen)}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            className="ctl ctl-sm gap-2 pl-1 pr-3.5"
          >
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-paper text-[11px] font-medium text-ink">
              {initials}
            </span>
            <span className="max-w-[9rem] truncate text-[13px] text-ink-2">{displayName}</span>
          </button>

          {menuOpen && (
            <div role="menu" className="menu absolute right-0 top-full z-50 mt-1 w-52 border border-rule-2 bg-paper">
              <div className="border-b border-rule px-3 py-2.5">
                <div className="label mb-0.5">{NAV.account}</div>
                <div className="truncate text-[11px] text-ink-2">{demo ? DEMO.name : user.email}</div>
              </div>
              <Link
                href="/settings"
                onClick={() => setMenuOpen(false)}
                className="block border-b border-rule px-3 py-2.5 text-[13px] text-ink hover:bg-paper-2"
              >
                {NAV.account}
              </Link>
              <button
                onClick={() => { setMenuOpen(false); signOut(); }}
                className="block w-full px-3 py-2.5 text-left text-[13px] text-ink hover:bg-paper-2"
              >
                Sign out
              </button>
            </div>
          )}
        </div>

        {/* mobile: everything collapses into the panel below */}
        <button
          onClick={() => setMobileOpen(!mobileOpen)}
          aria-label={NAV.menu}
          aria-expanded={mobileOpen}
          className="ctl ctl-sm ctl-icon ml-auto text-ink-2 md:hidden"
        >
          <span className="flex flex-col gap-[3px]" aria-hidden="true">
            <span className="block h-px w-4 bg-current" />
            <span className={`block h-px w-4 bg-current ${mobileOpen ? "opacity-0" : ""}`} />
            <span className="block h-px w-4 bg-current" />
          </span>
        </button>
      </div>

      {mobileOpen && (
        <div className="drop border-t border-rule bg-paper px-5 py-4 md:hidden">
          {search}
          <div className="mt-4 grid grid-cols-2 gap-2">
            <Link href="/portfolio" onClick={() => setMobileOpen(false)} className="ctl">
              {NAV.positions}
            </Link>
            <Link href="/calls" onClick={() => setMobileOpen(false)} className="ctl">
              {NAV.calls}
            </Link>
            <Link href="/settings" onClick={() => setMobileOpen(false)} className="ctl">
              {NAV.account}
            </Link>
          </div>
          <div className="mt-4 flex items-center justify-between border-t border-rule pt-4">
            <span className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-paper-3 text-[11px] text-ink">{initials}</span>
              <span className="truncate text-[13px] text-ink-2">{displayName}</span>
            </span>
            <button onClick={signOut} className="ctl ctl-sm">Sign out</button>
          </div>
        </div>
      )}

      {leaving && <DemoSignOut onClose={() => setLeaving(false)} />}
      {/* in the body, since the header's blur makes fixed elements inside it follow the header */}
      {message && createPortal(<Toast message={message} />, document.body)}
    </header>
  );
}
