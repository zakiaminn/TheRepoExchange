"use client";

import { useState } from "react";
import { isAuthError, type User } from "@supabase/supabase-js";
import { createClient } from "@/utils/supabase/client";
import { Field, Notice, Panel } from "@/components/ui";
import { AUTH, ERROR, KEEP } from "@/lib/copy";
import { isDemo } from "@/lib/demo";

const SET_PASSWORD = "/auth/reset?keep=1";

function readable(error: unknown): string {
  switch (isAuthError(error) ? error.code : undefined) {
    case "email_exists":
      return ERROR.registered;
    case "over_email_send_rate_limit":
    case "over_request_rate_limit":
      return ERROR.rateLimit;
    case "email_address_invalid":
    case "validation_failed":
      return KEEP.badEmail;
    default:
      return ERROR.emailSend;
  }
}

// turns a demo account into a full one: it's the same account with an email on it, so everything
// in it stays. supabase only takes a password once the address is confirmed, so the link in the
// email leads to the form for that
export function KeepAccount({ user, linkFailed }: { user: User; linkFailed: boolean }) {
  const [email, setEmail] = useState(user.new_email ?? "");
  const [sentTo, setSentTo] = useState(linkFailed ? null : user.new_email ?? null);
  const [error, setError] = useState<string | null>(linkFailed ? KEEP.linkFailed : null);
  const [sending, setSending] = useState(false);
  const supabase = createClient();

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setError(null);
    setSentTo(null);
    try {
      const { data, error } = await supabase.auth.updateUser(
        { email },
        { emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(SET_PASSWORD)}` }
      );
      if (error) throw error;
      // with email confirmation turned off in supabase, the address counts straight away
      if (!isDemo(data.user)) return window.location.assign(SET_PASSWORD);
      setSentTo(email);
    } catch (e) {
      setError(readable(e));
    }
    setSending(false);
  };

  return (
    <Panel className="p-6 sm:p-7">
      <p className="text-sm leading-relaxed text-ink-2">{KEEP.body}</p>
      <form onSubmit={send} className="mt-5 space-y-5">
        <Field label={AUTH.email}>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoComplete="email"
            className="field"
          />
        </Field>
        <button type="submit" disabled={sending} className="ctl ctl-primary w-full">
          {sending ? AUTH.sending : sentTo ? KEEP.resend : KEEP.send}
        </button>
      </form>
      {(error || sentTo) && (
        <div role="status" className="mt-5">
          <Notice tone={error ? "neg" : "brand"}>{error ?? KEEP.sent(sentTo ?? "")}</Notice>
        </div>
      )}
    </Panel>
  );
}
