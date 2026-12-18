import { unzipSync } from "fflate";
import { bounded } from "./providers";
import { digest } from "./state";
import { capacity, type Storage } from "./storage";

// Official Big Buck Bunny sample, published by the Blender Foundation under
// CC BY 3.0. The archive and its sole member are pinned so this command never
// authorizes an arbitrary file or a redirected request.
const url = "https://download.blender.org/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4.zip";
const archiveBytes = 64657225;
const archiveSha256 = "109e3ede8790bd633f374ca311d9cc61dce8d7f98f5b0797ca98199c9fbceedf";
const memberName = "BigBuckBunny_320x180.mp4";
const memberBytes = 64657027;
const memberSha256 = "f78f39603e6774907f2faafabf26a667f4a6fc31769ec304a8a8f7c62d280508";
const title = "Big Buck Bunny (2008).mp4";
export const attribution = "(c) copyright 2008, Blender Foundation / www.bigbuckbunny.org CC BY 3.0";

export async function downloadBunny(
  storage: Pick<Storage, "verify" | "publish">,
  http: typeof fetch = fetch,
) {
  // Verify the volume identity and reserve space before any network work.
  const volume = await storage.verify();
  capacity(volume.free, archiveBytes + memberBytes);
  const response = await http(url, {
    redirect: "error",
    signal: AbortSignal.timeout(300000),
  });
  const archive = await bounded(response, archiveBytes);
  if (archive.length !== archiveBytes || digest(archive) !== archiveSha256) throw Error("CHECKSUM");
  const member = unzipSync(archive)[memberName];
  if (!member || member.length !== memberBytes || digest(Buffer.from(member)) !== memberSha256)
    throw Error("CHECKSUM");
  const path = await storage.publish(["Downloads", "Complete"], title, Buffer.from(member));
  return { path, bytes: member.length, attribution };
}
