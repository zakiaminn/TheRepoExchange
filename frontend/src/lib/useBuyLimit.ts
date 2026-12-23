import { useEffect, useState } from "react";
import { createClient } from "@/utils/supabase/client";
import type { LimitResponse } from "@/lib/api";

// the signed-in account's buying limit for a repo, read from the ledger each time `ticker`
// goes from null to a repo. null until it arrives, or if the ledger can't be reached
export function useBuyLimit(ticker: string | null): LimitResponse | null {
  const [limit, setLimit] = useState<LimitResponse | null>(null);
  const [supabase] = useState(createClient);

  useEffect(() => {
    if (!ticker) return;
    let current = true;
    const load = async () => {
      setLimit(null);
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;
        const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/limits/${ticker}`, {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const data = res.ok ? await res.json() : null;
        if (current) setLimit(data);
      } catch {
        console.error("Couldn't read the buying limit.");
      }
    };
    load();
    return () => {
      current = false;
    };
  }, [ticker, supabase]);

  return limit;
}
