import { zipSync, strToU8 } from "fflate";
import { bounded } from "./providers";
import { digest } from "./state";

// Reviewed via https://xkcd.com/{number}/info.0.json. Pin each original so
// confirmation never authorizes an arbitrary file or a redirected request.
const sampler = [
  [
    "Barrel - Part 1",
    "barrel_cropped_(1).jpg",
    "f0fe7b43114786cf72649551290761a01b27cd85d9f1a97da7f58c2b505d4cf3",
  ],
  [
    "Petit Trees (sketch)",
    "tree_cropped_(1).jpg",
    "1621d92c8299c4d4343a93edaffd564a0c2ae90c33a49a9d2b84e734aaf4856f",
  ],
  [
    "Island (sketch)",
    "island_color.jpg",
    "43e08e61e11638abefdcfcf85f4c73c747ec07f4b5d562a20226e2ceccc523f1",
  ],
  [
    "Landscape (sketch)",
    "landscape_cropped_(1).jpg",
    "60204bcdf32c763beec1913a8b635df6a35ffd8c5dcf042ffda8f0a1a32e6ce6",
  ],
] as const;

export async function downloadXkcd(n: number, http: typeof fetch = fetch) {
  if (!Number.isSafeInteger(n) || n < 1 || n > sampler.length) throw Error("NEEDS_SOURCE");
  const [title, file, hash] = sampler[n - 1];
  const page = await bounded(
    await http("https://imgs.xkcd.com/comics/" + file, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    }),
    256 * 1024,
  );
  if (digest(page) !== hash) throw Error("CHECKSUM");
  const xml = `<ComicInfo><Title>${title}</Title><Series>xkcd</Series><Number>${n}</Number>
<Year>2006</Year><Writer>Randall Munroe</Writer><Penciller>Randall Munroe</Penciller>
<Web>https://xkcd.com/${n}/</Web><Summary>xkcd by Randall Munroe. Original image from https://xkcd.com/${n}/ under CC BY-NC 2.5. https://xkcd.com/license.html</Summary>
<LanguageISO>en</LanguageISO><PageCount>1</PageCount></ComicInfo>`;
  return Buffer.from(
    zipSync(
      { "001.jpg": page, "ComicInfo.xml": strToU8(xml) },
      { level: 0, mtime: new Date(2020, 0, 1) },
    ),
  );
}
