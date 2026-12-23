import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyBookUrl,
  getComicsDetailMirrors,
  parseBookMirrors,
} from "../packages/core/book-providers";

test("GetComics mirror extraction supports other hosts and rejects unsafe URLs", () => {
  assert.deepEqual(
    parseBookMirrors([
      "pixeldrain:Abcd1234",
      "mega:https://mega.nz/file/AbCdEf#secretkey",
      "https://www.mediafire.com/file/abc/book.cbz/file",
      "1fichier:https://1fichier.com/?abc123",
      "direct:https://files.example.test/book.cbz",
      "getcomics:/dls/token-1234",
      "intermediate page",
      "mega (manual)",
    ]),
    [
      { kind: "pixeldrain", id: "Abcd1234" },
      { kind: "link", provider: "mega", url: "https://mega.nz/file/AbCdEf#secretkey" },
      {
        kind: "link",
        provider: "mediafire",
        url: "https://www.mediafire.com/file/abc/book.cbz/file",
      },
      { kind: "link", provider: "1fichier", url: "https://1fichier.com/?abc123" },
      { kind: "link", provider: "direct", url: "https://files.example.test/book.cbz" },
      { kind: "link", provider: "getcomics", url: "https://getcomics.org/dls/token-1234" },
    ],
  );
  for (const raw of [
    "http://files.example.test/book.cbz",
    "https://user:pass@files.example.test/book.cbz",
    "https://127.0.0.1/book.cbz",
    "https://192.168.1.5/book.cbz",
    "https://getcomics.org/dls/../secret",
    "file:///C:/book.cbz",
  ])
    assert.equal(classifyBookUrl(raw), undefined, raw);
});

test("GetComics article pages expose mega, mediafire, 1fichier and direct mirror links", async () => {
  const page =
    '<html><body><a href="https://mega.nz/file/AbCdEf#key">MEGA</a>' +
    '<a href="https://www.mediafire.com/file/abc/book">MEDIAFIRE</a>' +
    '<a href="https://1fichier.com/?abc">1FICHIER</a>' +
    '<a href="https://getcomics.org/dls/token-1234">PIXELDRAIN</a>' +
    '<a href="https://pixeldrain.com/u/Abcd1234">DIRECT</a></body></html>';
  const calls: string[] = [];
  const http = async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
  };
  const mirrors = await getComicsDetailMirrors(
    http as unknown as typeof fetch,
    "/comics/signal-harbor-1/",
    new AbortController().signal,
  );
  assert.deepEqual(calls, ["https://getcomics.org/comics/signal-harbor-1/"]);
  assert.deepEqual(mirrors, [
    { kind: "link", provider: "mega", url: "https://mega.nz/file/AbCdEf#key" },
    {
      kind: "link",
      provider: "mediafire",
      url: "https://www.mediafire.com/file/abc/book",
    },
    { kind: "link", provider: "1fichier", url: "https://1fichier.com/?abc" },
    { kind: "link", provider: "getcomics", url: "https://getcomics.org/dls/token-1234" },
    { kind: "pixeldrain", id: "Abcd1234" },
  ]);
  await assert.rejects(
    getComicsDetailMirrors(
      http as unknown as typeof fetch,
      "/dls/evil",
      new AbortController().signal,
    ),
    /BAD_MANIFEST/,
  );
});

test("GetComics article extraction skips nav/CDN links and does not truncate real mirrors", async () => {
  const nav = [
    ...Array.from(
      { length: 24 },
      (_, index) =>
        `<a href="https://getcomics.org/cat/comics/${index}/">category ${index}</a>` +
        `<a href="https://i${index}.wp.com/getcomics.org/share/uploads/cover-${index}.jpg">cover ${index}</a>`,
    ),
    '<a href="https://getcomics.org/dc/signal-harbor-1/">self</a>' +
    '<a href="https://twitter.com/getcomics">social</a>',
  ].join("");
  const page =
    `<html><body>${nav}` +
    '<a class="button" href="https://getcomics.org/dls/token-1234">PIXELDRAIN</a>' +
    '<a href="https://mega.nz/file/AbCdEf#key">MEGA</a>' +
    '<a href="https://www.mediafire.com/file/abc/book">MEDIAFIRE</a>' +
    '<a href="https://1fichier.com/?abc">1FICHIER</a>' +
    '<a href="https://pixeldrain.com/u/Abcd1234">DIRECT</a>' +
    '<a href="https://light.getcomics.info/archive/book.cbz">DOWNLOAD</a>' +
    '<a href="https://mega.nz/file/AbCdEf#key">MEGA duplicate</a>' +
    "</body></html>";
  const http = async () =>
    new Response(page, { status: 200, headers: { "content-type": "text/html" } });
  const mirrors = await getComicsDetailMirrors(
    http as unknown as typeof fetch,
    "/comics/signal-harbor-1/",
    new AbortController().signal,
  );
  assert.deepEqual(mirrors, [
    { kind: "link", provider: "getcomics", url: "https://getcomics.org/dls/token-1234" },
    { kind: "link", provider: "mega", url: "https://mega.nz/file/AbCdEf#key" },
    {
      kind: "link",
      provider: "mediafire",
      url: "https://www.mediafire.com/file/abc/book",
    },
    { kind: "link", provider: "1fichier", url: "https://1fichier.com/?abc" },
    { kind: "pixeldrain", id: "Abcd1234" },
    {
      kind: "link",
      provider: "getcomics",
      url: "https://light.getcomics.info/archive/book.cbz",
    },
  ]);
});
