import type { Metadata } from "next";
import { AuthPreload } from "@/components/AuthPreload";
import { Board } from "@/components/Board";
import { DemoProvider } from "@/components/Demo";
import { demoOffered, discoverySnapshot, hasSessionCookie } from "@/lib/snapshot";

export const metadata: Metadata = {
  title: "Listings",
  description: "Every listing on The Repo Exchange and its current price, recalculated every hour from public GitHub numbers.",
  alternates: { canonical: "/listings" },
};

// every listing and its price, readable without an account
export default async function ListingsPage() {
  const [initial, maybeSignedIn, offered] = await Promise.all([discoverySnapshot(), hasSessionCookie(), demoOffered()]);
  return (
    <DemoProvider offered={offered}>
      {maybeSignedIn && <AuthPreload />}
      <Board initial={initial} maybeSignedIn={maybeSignedIn} />
    </DemoProvider>
  );
}
