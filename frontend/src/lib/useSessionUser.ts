import { useEffect, useState } from "react";
import type { User } from "@supabase/supabase-js";
import { createClient } from "@/utils/supabase/client";

// who the stored session belongs to: null for a visitor, undefined until it's been read. the
// listener fires INITIAL_SESSION straight away from the stored session, then again on sign-in,
// sign-out, token refresh and name changes. it only decides what to draw, and every page still
// checks the user itself
export function useSessionUser(): User | null | undefined {
  const [user, setUser] = useState<User | null>();
  const supabase = createClient();

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null);
    });
    return () => subscription.unsubscribe();
  }, [supabase.auth]);

  return user;
}
