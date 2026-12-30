"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { DEMO } from "@/lib/copy";
import { demoEnds, isDemo } from "@/lib/demo";
import { dateTime } from "@/lib/format";
import { checkSession, useSessionUser } from "@/lib/session";

// the line under the top bar in a demo account: what it is, how long it lasts and how to keep it
export function DemoStrip() {
  const user = useSessionUser();
  const demo = isDemo(user);
  const pathname = usePathname();

  // the stored session can be out of date: the email can have been confirmed on another
  // device, or the account deleted
  useEffect(() => {
    if (demo) checkSession();
  }, [demo]);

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
