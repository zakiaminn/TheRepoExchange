import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { KeptPageDemoProvider } from "@/components/Demo";
import { SITE_NAME, abs, isRepoName } from "@/lib/site";

type Params = { owner: string; repo: string };

// per-repo title, description, canonical and share card for /asset/[owner]/[repo]. it's a
// server layout because the page is a client component and can't export generateMetadata.
// the page renders in the browser from the ledger's data, so it's noindex to keep empty
// shells out of search, while social scrapers can still read the open graph tags for a
// shared link
export async function generateMetadata({
  params,
}: {
  params: Promise<Params>;
}): Promise<Metadata> {
  const { owner, repo } = await params;
  const path = `/asset/${owner.toLowerCase()}/${repo.toLowerCase()}`;
  const title = `${owner}/${repo}`;
  const description = `${owner}/${repo} on ${SITE_NAME}, priced every hour from the repository's public GitHub numbers. Trading is simulated.`;

  return {
    title,
    description,
    alternates: { canonical: path },
    robots: { index: false, follow: true },
    openGraph: {
      type: "website",
      siteName: SITE_NAME,
      url: abs(path),
      title: `${owner}/${repo}`,
      description,
      // og:image comes from the sibling opengraph-image.tsx
    },
    twitter: {
      card: "summary_large_image",
      title: `${owner}/${repo}`,
      description,
    },
  };
}

// anyone can type any address, so none are made at build time. each one is made the first time
// it's asked for and kept until the next deploy, so everyone gets the same html
export function generateStaticParams(): Params[] {
  return [];
}

// a name github couldn't have gets a 404. any other gets its page, since a repo that isn't listed
// can be added from there
export default async function AssetLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<Params>;
}) {
  const { owner, repo } = await params;
  if (!isRepoName(owner, repo)) notFound();
  return <KeptPageDemoProvider>{children}</KeptPageDemoProvider>;
}
