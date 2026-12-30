"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { DEMO, ERROR, ORDER } from "@/lib/copy";
import { getAuth } from "@/lib/session";

// asks before signing out of a demo account, since nobody can get back into one. going ahead
// deletes it
export function DemoSignOut({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  const signOut = async () => {
    setDeleting(true);
    setError(null);
    const auth = await getAuth().catch(() => null);
    if (!auth) {
      setError(ERROR.signOut);
      setDeleting(false);
      return;
    }
    try {
      const { data: { session } } = await auth.getSession();
      if (session) {
        const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/demo/end`, {
          method: "POST",
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        // a 401 means the account has already gone
        if (!res.ok && res.status !== 401) {
          setError((await res.json()).error ?? ERROR.unexpected);
          setDeleting(false);
          return;
        }
        await auth.signOut({ scope: "local" });
      }
      window.location.assign("/");
    } catch {
      setError(DEMO.notDeleted);
      setDeleting(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      onCancel={(e) => { if (deleting) e.preventDefault(); }}
      aria-labelledby="demo-sign-out"
      className="m-auto w-[27rem] max-w-[calc(100vw-2.5rem)] border border-rule-2 bg-paper p-6 text-ink backdrop:bg-[var(--scrim)] sm:p-7"
    >
      <h2 id="demo-sign-out" className="display text-2xl">{DEMO.leaveTitle}</h2>
      <p className="mt-3 text-sm leading-relaxed text-ink-2">{DEMO.leaveBody}</p>
      {error && <p role="alert" className="mt-4 text-[13px] leading-relaxed text-neg">{error}</p>}
      <div className="mt-6 grid gap-2">
        <Link href="/settings" onClick={() => dialog.current?.close()} className="ctl ctl-primary">
          {DEMO.keep}
        </Link>
        <button type="button" onClick={signOut} disabled={deleting} className="ctl">
          {deleting ? DEMO.leaving : DEMO.leave}
        </button>
        <button type="button" onClick={() => dialog.current?.close()} disabled={deleting} className="ctl">
          {ORDER.cancel}
        </button>
      </div>
    </dialog>
  );
}
