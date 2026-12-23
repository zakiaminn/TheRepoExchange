import type { Metadata } from "next";
import Link from "next/link";
import { SITE_NAME } from "@/lib/site";
import { DEMO_ADDED, DEMO_DAYS, DEMO_LISTINGS } from "@/lib/demo";
import { times } from "@/lib/copy";
import { count, usd } from "@/lib/format";
import { JUST_ADDED_DAYS, LIMIT_DAYS, LIMIT_PER_STAR, SMALL_REPO_LIMIT, SMALL_REPO_STARS } from "@/lib/limits";
import { GROWTH_MIN_STARS } from "@/lib/pricing";
import { demoOffered } from "@/lib/snapshot";

export const metadata: Metadata = {
  title: "FAQ",
  description: `Common questions about ${SITE_NAME}: what it is, how prices are set, repo calls, and whether any of it is real.`,
  alternates: { canonical: "/faq" },
};

// answers are plain strings so the same data feeds both the page and the FAQPage
// structured data below. `more` links to a fuller answer where there is one
type QA = { q: string; a: string; more?: { href: string; label: string } };
type Group = { group: string; items: QA[] };

// the questions about demo accounts only show while they're on offer
const questions = (demo: boolean): Group[] => [
  {
    group: "The basics",
    items: [
      {
        q: "What is The Repo Exchange?",
        a: "TRX is a simulated market where open-source GitHub repositories are listed like securities and priced from their live public activity. You place simulated buy and sell orders and build a portfolio. It is part game, part experiment in valuing open source.",
      },
      {
        q: "Is any of this real? Can I make or lose real money?",
        a: "No. TRX is a simulation. Every account starts with 100,000 dollars of simulated capital, and balances are fictional: they have no cash value and cannot be deposited, withdrawn, or redeemed. No real money is ever involved, so there is nothing real to win or lose.",
        more: { href: "/legal/disclaimer", label: "Read the disclaimer" },
      },
      {
        q: "Is this investing? Are the listings securities?",
        a: "No. Listings are not securities, and nothing on TRX is investment, financial, or trading advice. A position confers no ownership of, claim on, or stake in any repository or the people who maintain it.",
      },
    ],
  },
  {
    group: "Getting started",
    items: [
      {
        q: "How do I start?",
        a: "Open an account with an email address. It is credited with 100,000 dollars of simulated capital straight away. No deposit is required, and none can be accepted.",
      },
      ...(demo
        ? [
            {
              q: "Can I try it without signing up?",
              a: `Yes. "Try a demo account" opens an account without an email address or password. It works like any other, except that it can only add ${DEMO_ADDED} repositories to its listings. It opens with shares in up to ${DEMO_LISTINGS} listings, bought at the prices then, and the rest of its 100,000 dollars in cash.`,
            },
            {
              q: "What happens to a demo account?",
              a: `It's deleted ${DEMO_DAYS} days after it opens, with its cash, shares, calls and trade history. Signing out deletes it straight away, because nobody could sign in to it again. To keep it, add an email address on its account page and confirm it. It's then a full account with everything still in it.`,
            },
          ]
        : []),
      {
        q: "How much does it cost?",
        a: "Nothing. The service is free to use, and there is no payment step because there is no real money in the system.",
      },
    ],
  },
  {
    group: "Prices",
    items: [
      {
        q: "How are prices set?",
        a: `From the repository's public GitHub numbers and how fast it's gaining stars. Stars, forks, watchers and open pull requests add to a price, and open issues take from it, up to a cap. Pull requests and issues count on a log scale. The total is then multiplied by the growth in stars over the last week, with extra weight on the last day: ${times(0)} for a repository that isn't growing, ${times(1)} at 1% a week and ${times(10)} at 10%. A repository with under ${count(GROWTH_MIN_STARS)} stars is measured against ${count(GROWTH_MIN_STARS)}, so a few new stars can't multiply a small one's price. Prices are recalculated every hour.`,
      },
      {
        q: "Can I check a price myself?",
        a: "Yes. Each listing page works the price out line by line, and the lines add up to it. The current numbers are GitHub's, so you can compare them with the repository's page. That page doesn't show past star counts, so the two earlier ones come from TRX's own hourly readings, and the listing says when each was taken. If there's no reading from then, because the listing is new or an update was missed, it says how the count was filled in.",
      },
      {
        q: "Why did a price move?",
        a: "Because the numbers behind it changed: stars, forks, watchers, pull requests, issues, or how fast the stars are coming in. A price can fall while a repository is still gaining stars, if it's gaining them more slowly than before. Nothing is set by hand.",
      },
      {
        q: "What happens when the formula changes?",
        a: "Every listing gets its price from the new formula, so prices change even though nothing happened on GitHub. The price you paid for each holding is scaled by that listing's own change, so the percentage it's up or down stays the same. What your account is worth does change, and the portfolio page shows how much of that came from the formula. Past prices on a listing's chart are scaled the same way.",
      },
    ],
  },
  {
    group: "Buying limits",
    items: [
      {
        q: "How much of a repository can I buy?",
        a: `Up to ${usd(LIMIT_PER_STAR)} per star, so ${usd(100000 * LIMIT_PER_STAR)} of a repository with 100,000 stars. Repositories under ${count(SMALL_REPO_STARS)} stars, and ones people added in the last ${JUST_ADDED_DAYS} days, share one limit of ${usd(SMALL_REPO_LIMIT)}. The limit covers what you hold, at what you paid for it, and separately what you buy in any ${LIMIT_DAYS} days. The order ticket shows how much is left. Selling has no limit.`,
      },
      {
        q: "Can an owner move their own repository's price?",
        a: `Yes. An owner can open and close issues and pull requests, and small repositories move the most: closing 20 issues and opening 50 pull requests takes an empty one from $1.80 to $8.04. The buying limits are there so that this can't earn much. That change earns about $350 a week at most across every repository under ${count(SMALL_REPO_STARS)} stars, or about $750 if 50 other accounts star, fork and watch the repository as well.`,
      },
    ],
  },
  {
    group: "Repo calls",
    items: [
      {
        q: "What is a repo call?",
        a: "A repo call is a simulated prediction: you stake simulated capital on a repository's star count reaching a target by a chosen deadline. The lowest target follows the repository's recent growth and the length of the call. On past star counts, a call at it would have won about three times in ten. Settlement is even-money.",
      },
      {
        q: "How does a call settle?",
        a: "It's judged on the first star count recorded after its deadline, usually within the hour, the same figure the price is built from. If you were right you are paid even money; if you were wrong you lose the stake. All of it is simulated.",
      },
      {
        q: "What if a repository is delisted before my call resolves?",
        a: "The call is judged on the last star count on record, so hiding or deleting a repository can't turn a losing call into a refund. That happens once the hourly update has run in six separate hours since the deadline without a count for it. Hours when the update isn't running don't count. A call is only voided, with the stake refunded, if there's no star data for it at all.",
      },
      {
        q: "Can someone buy stars to win a call or move a price?",
        a: "Yes, nothing here can tell a bought star from a real one. A burst of stars counts as growth: 1,000 in a day can double the price of a repository with 10,000 that wasn't growing, and that wears off over the next week. The buying limits cap what anyone can make from it. A call takes fewer: on a repository that isn't growing, the lowest target is 10 stars away. Stakes are capped at $10,000 per call and across your open calls, and all of it is simulated, so buying stars can only win simulated cash.",
      },
    ],
  },
  {
    group: "Data, privacy, and GitHub",
    items: [
      {
        q: "Where does the data come from?",
        a: "From public GitHub data, read from the GitHub REST API once an hour. Only public repository activity is used.",
      },
      {
        q: "Is TRX affiliated with GitHub?",
        a: "No. TRX is not affiliated with, endorsed by, or sponsored by GitHub, Microsoft, or any repository or maintainer shown here. Repository names and marks belong to their owners and are used only to identify the public repositories a listing refers to.",
      },
      {
        q: "What data do you collect about me?",
        a: `Very little: the email you register with, an authentication credential you never share with us in plain text, and the simulated activity you generate. ${demo ? "A demo account has no email or credential. " : ""}There is no real money, so we never collect payment details, and we do not sell your data.`,
        more: { href: "/legal/privacy", label: "Read the privacy policy" },
      },
      {
        q: "Can I delete my account?",
        a: `Yes. Contact us and we will delete your account and the data tied to it, subject to any records we are required to keep. ${demo ? "A demo account is deleted when you sign out of it. " : ""}The privacy policy explains your rights and how to exercise them.`,
        more: { href: "/legal/privacy", label: "Read the privacy policy" },
      },
    ],
  },
];

const faqJsonLd = (groups: Group[]) => ({
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: groups.flatMap((g) => g.items).map((item) => ({
    "@type": "Question",
    name: item.q,
    acceptedAnswer: { "@type": "Answer", text: item.a },
  })),
});

// rebuilt at most once a minute, to follow whether demo accounts are on offer
export const revalidate = 60;

export default async function FAQ_() {
  const groups = questions(await demoOffered());
  return (
    <div className="flex-1">
      <main className="mx-auto w-full max-w-[52rem] px-5 py-10 sm:px-8 sm:py-14">
        <Link href="/" className="label inline-block sig">
          ← Back to the exchange
        </Link>

        <div className="mt-6 mb-8 flex items-baseline justify-between gap-4 border-b border-rule pb-3">
          <span className="label label-ink">FAQ</span>
          <span className="ref">{SITE_NAME}</span>
        </div>

        <header className="mb-4 border-b border-rule-2 pb-8">
          <h1 className="display text-[clamp(1.75rem,3.4vw,2.5rem)] text-ink">
            Frequently asked questions
          </h1>
          <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-2">
            What TRX is, how the prices are built, and how much of it is real.
            The short answer to that last one is: none of the money.
          </p>
        </header>

        {groups.map((g) => (
          <section key={g.group} className="mt-12">
            <div className="mb-2 border-b border-rule pb-2">
              <span className="label label-ink">{g.group}</span>
            </div>
            <dl>
              {g.items.map((item) => (
                <div key={item.q} className="border-t border-rule py-6 first:border-t-0">
                  <dt className="text-[15px] font-medium text-ink">{item.q}</dt>
                  <dd className="prose-measure mt-2 text-sm leading-relaxed text-ink-2">
                    {item.a}
                    {item.more ? (
                      <>
                        {" "}
                        <Link href={item.more.href} className="link">
                          {item.more.label}
                        </Link>
                        .
                      </>
                    ) : null}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}

        <p className="ref mt-14 border-t border-rule-2 pt-6">
          Still stuck? See the{" "}
          <Link href="/legal/terms" className="link">
            Terms
          </Link>{" "}
          and{" "}
          <Link href="/legal/privacy" className="link">
            Privacy Policy
          </Link>
          , or the per-listing pages, where every price shows its own working.
        </p>

        {/* FAQPage structured data */}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd(groups)) }}
        />
      </main>
    </div>
  );
}
