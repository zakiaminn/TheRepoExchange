import type { User } from "@supabase/supabase-js";

// the numbers behind demo accounts, for the copy that explains them. the ledger enforces them,
// in ledger/demo.js
export const DEMO_DAYS = 7;
export const DEMO_LISTINGS = 4;
export const DEMO_ADDED = 3;

// a demo account is a supabase user with no email, password or google sign-in
export function isDemo(user: User | null | undefined): boolean {
  return user?.is_anonymous === true;
}

// when a demo account runs out
export function demoEnds(user: User): Date {
  return new Date(Date.parse(user.created_at) + DEMO_DAYS * 24 * 60 * 60 * 1000);
}
