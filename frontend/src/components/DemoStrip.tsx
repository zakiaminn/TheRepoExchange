"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { createClient } from "@/utils/supabase/client";
import { DEMO } from "@/lib/copy";
import { demoEnds, isDemo } from "@/lib/demo";
import { dateTime } from "@/lib/format";
import { useSessionUser } from "@/lib/useSessionUser";

// the line under the top bar in a demo account: what it is, how long it lasts and how to keep it
export function DemoStrip() {
  const user = useSessionUser();
  const demo = isDemo(user);
  const pathname = usePathname();
  const supabase = createClient();

  // the stored session can be out of date: the email can have been confirmed on another
  // device, or the account deleted
  useEffect(() => {
    if (!demo) return;
    supabase.auth.getUser().then(({ data, error }) => {
      if (error?.code === "user_not_found") supabase.auth.signOut({ scope: "local" });
      else if (data.user && !isDemo(data.user)) supabase.auth.refreshSession();
    });
  }, [demo, supabase.auth]);

  if (!user || !demo || pathname === "/login") return null;

  const ends = demoEnds(user);
  return (
    <div className="border-b border-rule bg-paper-2">
      <p className="mx-auto max-w-[76rem] px-5 py-2.5 text-[13px] leading-relaxed text-ink-2 sm:px-8">
        {DEMO.strip}{" "}
        <time dateTime={ends.toISOString()} className="figure whitespace-nowrap text-[12px] text-ink">
          {dateTime(ends)}
        </time>
        . <Link href="/settings" className="link whitespace-nowrap">{DEMO.stripKeep}</Link>
      </p>
    </div>
  );
}
