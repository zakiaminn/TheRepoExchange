"use client";

import { Suspense } from "react";
import dynamic from "next/dynamic";

const Nothing = () => null;
const Client = dynamic(() => import("@/utils/supabase/client").then(() => Nothing, () => Nothing));

// draws nothing. with it in a page's html, the browser gets supabase's client along with the page's
// own files instead of after them
export function AuthPreload() {
  return (
    <Suspense>
      <Client />
    </Suspense>
  );
}
