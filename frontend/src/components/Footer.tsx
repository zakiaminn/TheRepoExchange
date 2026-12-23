import Link from "next/link";
import { Wordmark } from "@/components/Logo";
import { FOOTER } from "@/lib/copy";
import { AUTHOR_URL, SOURCE_URL } from "@/lib/site";

const PAGES = [
  { href: "/listings", label: "Listings" },
  { href: "/faq", label: "FAQ" },
  { href: "/legal/terms", label: "Terms" },
  { href: "/legal/privacy", label: "Privacy" },
  { href: "/legal/disclaimer", label: "Disclaimer" },
];

// the bottom of every page: what the site is made with, the other pages, and links to the
// source and to who built it
export function Footer() {
  return (
    <footer className="border-t border-rule">
      <div className="mx-auto flex max-w-[76rem] flex-col gap-x-12 gap-y-8 px-5 py-10 sm:flex-row sm:justify-between sm:px-8">
        <div>
          <Wordmark size="sm" />
          <p className="mt-3 max-w-sm text-[12px] leading-relaxed text-ink-3">{FOOTER.colophon}</p>
          <p className="mt-3 text-[12px] text-ink-3">{FOOTER.rights(new Date().getFullYear())}</p>
        </div>
        <div className="flex flex-col gap-4 text-[13px] sm:items-end">
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            <a href={SOURCE_URL} className="link">{FOOTER.source}</a>
            <a href={AUTHOR_URL} rel="author" className="link">{FOOTER.author}</a>
          </div>
          <nav className="flex flex-wrap gap-x-5 gap-y-2 text-ink-2" aria-label="Site">
            {PAGES.map((page) => (
              <Link key={page.href} href={page.href} className="sig">{page.label}</Link>
            ))}
          </nav>
        </div>
      </div>
    </footer>
  );
}
