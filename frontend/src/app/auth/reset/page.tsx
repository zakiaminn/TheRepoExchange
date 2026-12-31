"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Wordmark } from "@/components/Logo";
import { SectionRule, Field, Pending, Notice } from "@/components/ui";
import { AUTH, ERROR, KEEP } from "@/lib/copy";
import { MIN_PASSWORD, getAuth, getSession } from "@/lib/session";

// the "set a new password" step. you land here from the reset email link: supabase ->
// /auth/callback (verifies the link, sets a recovery session) -> here. so by the time
// this renders there should already be a session, and updateUser({ password }) just
// works. if there's no session, the link was bad or expired and we say so instead of
// showing the form.
//
// the link that confirms a demo account's email comes here too, with ?keep=1. that account
// has never had a password, so the wording is different
export default function ResetPage() {
  const [ready, setReady] = useState<boolean | null>(null); // null = still checking
  const [keep, setKeep] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: "success" | "error" } | null>(null);

  const router = useRouter();

  useEffect(() => {
    getSession().then(
      (session) => {
        setKeep(new URLSearchParams(window.location.search).has("keep"));
        setReady(!!session);
      },
      () => setMessage({ text: ERROR.authCode, type: "error" })
    );
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < MIN_PASSWORD) {
      setMessage({ text: ERROR.password, type: "error" });
      return;
    }
    if (password !== confirm) {
      setMessage({ text: AUTH.mismatch, type: "error" });
      return;
    }
    setLoading(true);
    setMessage(null);
    try {
      const { error } = await (await getAuth()).updateUser({ password });
      if (error) throw error;
      setMessage({ text: keep ? KEEP.saved : AUTH.passwordUpdated, type: "success" });
      // the recovery session works as a normal session, so this sends them in
      setTimeout(() => {
        router.push(keep ? "/portfolio" : "/");
        router.refresh();
      }, 1300);
    } catch (err) {
      const raw = (err instanceof Error ? err.message : "").toLowerCase();
      const text =
        raw.includes("longer than") ? ERROR.passwordLong :
        raw.includes("password") && raw.includes("characters") ? ERROR.password : ERROR.unexpected;
      setMessage({ text, type: "error" });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col justify-center px-5 py-12">
      <div className="mx-auto w-full max-w-sm">
        <Link href="/" className="mb-10 block">
          <Wordmark size="md" />
        </Link>

        <SectionRule label={keep ? KEEP.kicker : AUTH.resetKicker} className="mb-7" />

        <h1 className="display mb-2 text-3xl text-ink">{keep ? KEEP.title : AUTH.resetTitle}</h1>
        <p className="mb-8 text-sm leading-relaxed text-ink-2">{keep ? KEEP.passwordBody : AUTH.resetBody}</p>

        {ready === null ? (
          <Pending>{AUTH.verifyingLink}</Pending>
        ) : ready === false ? (
          <Notice label="Link expired" tone="neg">
            {AUTH.linkExpired}{" "}
            <Link href="/login?mode=forgot" className="link">
              Request a new one
            </Link>
            .
          </Notice>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <Field label={AUTH.newPassword} hint={AUTH.passwordHint}>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="new-password"
                className="field pointer-fine:text-[13px]"
              />
            </Field>
            <Field label={AUTH.confirmPassword}>
              <input
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
                autoComplete="new-password"
                className="field pointer-fine:text-[13px]"
              />
            </Field>
            <button type="submit" disabled={loading} className="ctl ctl-primary w-full">
              {keep ? (loading ? KEEP.saving : KEEP.save) : loading ? AUTH.updating : AUTH.updatePassword}
            </button>
          </form>
        )}

        {message && (
          <div
            className={`mt-6 border-l-2 pl-4 text-[13px] leading-relaxed ${
              message.type === "success" ? "border-l-pos text-ink-2" : "border-l-neg text-neg"
            }`}
            role="status"
          >
            {message.text}
          </div>
        )}
      </div>
    </div>
  );
}
