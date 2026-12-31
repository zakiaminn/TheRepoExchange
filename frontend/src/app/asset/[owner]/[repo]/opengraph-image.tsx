import { ImageResponse } from "next/og";
import { OG, OG_SIZE, OG_CONTENT_TYPE, Lockup, Footer, ogFonts } from "@/lib/og";
import { isRepoName } from "@/lib/site";
import { isListed } from "@/lib/snapshot";

export const alt = "Listing on The Repo Exchange";
export const size = OG_SIZE;
export const contentType = OG_CONTENT_TYPE;

// width the repo name has to fit in: the card minus its side padding
const NAME_WIDTH = 1200 - 88 * 2;

// the cards this server has drawn. one listing's card can be asked for at any number of addresses,
// since the query can be anything
const drawn = new Map<string, ArrayBuffer>();

// the per-listing share card. a listing's card is kept by vercel until the next deploy, and a repo
// that isn't listed gets a 404 that nobody keeps, since it can be listed later. when the ledger
// can't say whether it's listed, the card is drawn and not kept
export default async function Image({
  params,
}: {
  params: Promise<{ owner: string; repo: string }>;
}) {
  const { owner, repo } = await params;
  const listed = isRepoName(owner, repo) && (await isListed(owner, repo));
  if (listed === false) {
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  // every spelling of a name shares one card
  const [o, r] = [owner.toLowerCase(), repo.toLowerCase()];
  const png = drawn.get(`${o}/${r}`) ?? (await (await draw(o, r)).arrayBuffer());
  if (listed) drawn.set(`${o}/${r}`, png);
  return new Response(png, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": listed ? "public, max-age=0, s-maxage=31536000" : "no-store",
    },
  });
}

// just the owner and repo. no price, since the card is kept for longer than one lasts
async function draw(owner: string, repo: string): Promise<ImageResponse> {
  // shrinks long names to fit one line instead of clipping them. 0.58em is a safe
  // average advance for bricolage semibold in mixed case
  const nameSize = Math.round(Math.min(120, NAME_WIDTH / (repo.length * 0.58)));

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          background: OG.ground,
          color: OG.ink,
          fontFamily: "Bricolage",
          padding: "72px 88px 64px",
        }}
      >
        <Lockup s={44} />

        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", fontSize: 34, fontWeight: 400, color: OG.ink2 }}>
            {owner}
          </div>
          <div
            style={{
              display: "flex",
              fontSize: nameSize,
              fontWeight: 600,
              lineHeight: 1,
              letterSpacing: -nameSize * 0.02,
            }}
          >
            {repo}
          </div>
        </div>

        <Footer note="Priced from GitHub activity" />
      </div>
    ),
    { ...size, fonts: await ogFonts() },
  );
}
