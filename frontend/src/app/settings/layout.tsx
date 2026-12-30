import type { Metadata } from "next";
import { AuthPreload } from "@/components/AuthPreload";
import { ACCOUNT } from "@/lib/copy";

// signed-in only, so it's kept out of search. the page is a client component and can't
// export metadata itself
export const metadata: Metadata = {
  title: ACCOUNT.title,
  robots: { index: false, follow: true },
};

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <AuthPreload />
      {children}
    </>
  );
}
