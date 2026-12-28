import test from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertPublicHost,
  classifyBookUrl,
  downloadBookMirrorLink,
  getComicsDetailMirrors,
  isPrivateHost,
  parseBookMirrors,
  providerRetryAfter,
} from "../packages/core/book-providers";
import type { Storage } from "../packages/core/storage";
import { digest } from "../packages/core/state";

const publicResolver = async () => ["93.184.216.34"];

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

test("URL validation rejects loopback, private, link-local and mapped literals on redirects", async () => {
  for (const raw of [
    "https://[::ffff:127.0.0.1]/book.cbz",
    "https://[::ffff:7f00:1]/book.cbz",
    "https://[::1]/book.cbz",
    "https://[::]/book.cbz",
    "https://[fe80::1]/book.cbz",
    "https://[fc00::1]/book.cbz",
    "https://[fd12::1]/book.cbz",
    "https://[::ffff:10.0.0.1]/book.cbz",
    "https://[::ffff:192.168.1.1]/book.cbz",
    "https://[2001:db8::1]/book.cbz",
    "https://[ff02::1]/book.cbz",
    "https://[64:ff9b::7f00:1]/book.cbz",
    "https://[2002:7f00:1::]/book.cbz",
    "https://2130706433/book.cbz",
    "https://0x7f000001/book.cbz",
    "https://0177.0.0.1/book.cbz",
    "https://127.1/book.cbz",
    "https://10.0.0.1/book.cbz",
    "https://172.16.0.1/book.cbz",
    "https://192.168.1.1/book.cbz",
    "https://169.254.1.1/book.cbz",
    "https://0.0.0.0/book.cbz",
    "https://localhost./book.cbz",
    "https://foo.localhost/book.cbz",
  ])
    assert.equal(classifyBookUrl(raw), undefined, raw);
  const root = await mkdtemp(join(tmpdir(), "mm-url-redirect-"));
  try {
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async () => root,
    } as unknown as Storage;
    const calls: string[] = [];
    const http = async (input: string | URL | Request) => {
      calls.push(String(input));
      if (calls.length === 1)
        return new Response(null, {
          status: 302,
          headers: { location: "https://[::ffff:127.0.0.1]/secret" },
        });
      return new Response(Buffer.from("PK\x03\x04synthetic"), {
        status: 200,
        headers: { "content-length": "13" },
      });
    };
    await assert.rejects(
      downloadBookMirrorLink(
        http as unknown as typeof fetch,
        storage,
        {
          kind: "link",
          provider: "direct",
          url: "https://files.example.test/book.cbz",
        },
        { signal: new AbortController().signal, resolver: publicResolver },
      ),
      /UNSAFE_REDIRECT/,
    );
    assert.deepEqual(calls, ["https://files.example.test/book.cbz"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mirror failures record safe reason codes without URLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-mirror-reasons-"));
  try {
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async () => root,
    } as unknown as Storage;
    const mirror = {
      kind: "link" as const,
      provider: "direct" as const,
      url: "https://files.example.test/book.cbz",
    };
    const cases: [string, () => Response, RegExp][] = [
      [
        "html",
        () =>
          new Response("<html><body>wait</body></html>", {
            status: 200,
            headers: { "content-type": "text/html", "content-length": "31" },
          }),
        /BAD_MAGIC_HTML/,
      ],
      [
        "invalid length",
        () =>
          new Response(Buffer.from("PK\x03\x04synthetic"), {
            status: 200,
            headers: { "content-type": "application/zip", "content-length": "abc" },
          }),
        /BAD_MAGIC_NO_LENGTH/,
      ],
      [
        "wrong type",
        () =>
          new Response("not an archive", {
            status: 200,
            headers: { "content-type": "application/octet-stream", "content-length": "14" },
          }),
        /BAD_MAGIC_WRONG_TYPE/,
      ],
    ];
    for (const [label, make, pattern] of cases) {
      await assert.rejects(
        downloadBookMirrorLink(
          (async () => make()) as unknown as typeof fetch,
          storage,
          mirror,
          { signal: new AbortController().signal, resolver: publicResolver },
        ),
        (error: Error) => {
          assert.match(error.message, pattern, label);
          assert.ok(!error.message.includes("https://"), label);
          assert.ok(!error.message.includes("files.example.test"), label);
          return true;
        },
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("chunked archives without Content-Length are accepted with a size limit and full validation", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-chunked-"));
  try {
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async () => root,
    } as unknown as Storage;
    const mirror = {
      kind: "link" as const,
      provider: "direct" as const,
      url: "https://files.example.test/book.cbz",
    };
    const chunked = (data: Buffer, headers: Record<string, string> = {}) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.from(data));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/zip", ...headers } },
      );
    const zip = Buffer.from("PK\x03\x04synthetic");
    const downloaded = await downloadBookMirrorLink(
      (async () => chunked(zip)) as unknown as typeof fetch,
      storage,
      mirror,
      { signal: new AbortController().signal, resolver: publicResolver },
    );
    assert.equal(downloaded.data.equals(zip), true);
    assert.equal(downloaded.cbr, undefined);
    const rar = Buffer.concat([Buffer.from("526172211a0700", "hex"), Buffer.from("synthetic")]);
    const cbr = await downloadBookMirrorLink(
      (async () => chunked(rar, { "content-type": "application/octet-stream" })) as unknown as typeof fetch,
      storage,
      mirror,
      { signal: new AbortController().signal, resolver: publicResolver },
    );
    assert.equal(cbr.cbr, true);
    assert.ok(cbr.path);
    await rm(cbr.path, { force: true });
    await assert.rejects(
      downloadBookMirrorLink(
        (async () => chunked(Buffer.from("<html>wait</html>"), { "content-type": "text/html" })) as unknown as typeof fetch,
        storage,
        mirror,
        { signal: new AbortController().signal, resolver: publicResolver },
      ),
      /BAD_MAGIC_HTML/,
    );
    await assert.rejects(
      downloadBookMirrorLink(
        (async () => chunked(Buffer.from("not an archive"))) as unknown as typeof fetch,
        storage,
        mirror,
        { signal: new AbortController().signal, resolver: publicResolver },
      ),
      /BAD_MAGIC_WRONG_TYPE/,
    );
    const tight = {
      verify: async () => ({ free: 20 * 2 ** 30 + 100, total: 2 ** 41 }),
      dir: async () => root,
    } as unknown as Storage;
    await assert.rejects(
      downloadBookMirrorLink(
        (async () => chunked(Buffer.alloc(200, 0x50))) as unknown as typeof fetch,
        tight,
        mirror,
        { signal: new AbortController().signal, resolver: publicResolver },
      ),
      /SIZE_LIMIT/,
    );
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTP failures record the status class safely", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-http-status-"));
  try {
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async () => root,
    } as unknown as Storage;
    await assert.rejects(
      getComicsDetailMirrors(
        (async () =>
          new Response("down", {
            status: 503,
            headers: { "content-type": "text/plain", "content-length": "4" },
          })) as unknown as typeof fetch,
        "/comics/signal-harbor-1/",
        new AbortController().signal,
      ),
      (error: Error) => {
        assert.match(error.message, /PROVIDER_HTTP_5XX/);
        assert.ok(!error.message.includes("https://"));
        return true;
      },
    );
    await assert.rejects(
      downloadBookMirrorLink(
        (async () =>
          new Response("missing", {
            status: 404,
            headers: { "content-type": "text/plain", "content-length": "7" },
          })) as unknown as typeof fetch,
        storage,
        {
          kind: "link",
          provider: "direct",
          url: "https://files.example.test/book.cbz",
        },
        { signal: new AbortController().signal, resolver: publicResolver },
      ),
      (error: Error) => {
        assert.match(error.message, /PROVIDER_HTTP_4XX/);
        assert.ok(!error.message.includes("https://"));
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mirror cleanup only removes app-created partials and never library files or link targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-mirror-safety-"));
  try {
    const incomplete = join(root, "Downloads", "Incomplete");
    const library = join(root, "Library");
    await mkdir(incomplete, { recursive: true });
    await mkdir(library, { recursive: true });
    const libraryFile = join(library, "book.cbz");
    await writeFile(libraryFile, "library bytes");
    const sentinel = join(incomplete, "keep.part");
    await writeFile(sentinel, "sentinel");
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async () => incomplete,
    } as unknown as Storage;
    const mirror = {
      kind: "link" as const,
      provider: "direct" as const,
      url: "https://files.example.test/book.cbz",
    };
    const zip = Buffer.from("PK\x03\x04synthetic");
    const downloaded = await downloadBookMirrorLink(
      (async () =>
        new Response(zip, {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(zip.length) },
        })) as unknown as typeof fetch,
      storage,
      mirror,
      { signal: new AbortController().signal, resolver: publicResolver },
    );
    assert.equal(downloaded.data.equals(zip), true);
    assert.deepEqual((await readdir(incomplete)).sort(), ["keep.part"]);
    assert.equal(await readFile(libraryFile, "utf8"), "library bytes");
    const expectedSha256 = "a".repeat(64);
    const baseKey = digest(
      ["book-mirror-part", mirror.provider, mirror.url, expectedSha256].join("\n"),
    ).slice(0, 40);
    const linked = join(incomplete, baseKey + ".1000.tok.part");
    let hardLinked = false;
    try {
      await link(libraryFile, linked);
      hardLinked = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EPERM", "EISDIR", "ENOTSUP", "EXDEV", "ENOSYS"].includes(String(code))) throw error;
      await mkdir(linked);
    }
    let calls = 0;
    await assert.rejects(
      downloadBookMirrorLink(
        (async () => {
          calls++;
          throw Error("HTTP should not run");
        }) as unknown as typeof fetch,
        storage,
        mirror,
        { signal: new AbortController().signal, resolver: publicResolver, expectedSha256 },
      ),
      /UNSAFE_PATH/,
    );
    assert.equal(calls, 0);
    assert.equal(await readFile(libraryFile, "utf8"), "library bytes");
    if (hardLinked) assert.equal(await readFile(linked, "utf8"), "library bytes");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTP status classes distinguish auth, missing, timeout, rate limit and server errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-status-classes-"));
  try {
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async () => root,
    } as unknown as Storage;
    const mirror = {
      kind: "link" as const,
      provider: "direct" as const,
      url: "https://files.example.test/book.cbz",
    };
    const cases: [number, string, boolean][] = [
      [401, "PROVIDER_AUTH", false],
      [403, "PROVIDER_AUTH", false],
      [404, "PROVIDER_HTTP_4XX", false],
      [408, "PROVIDER_TIMEOUT", true],
      [429, "RATE_LIMIT", true],
      [500, "PROVIDER_HTTP_5XX", true],
      [503, "PROVIDER_HTTP_5XX", true],
    ];
    for (const [status, code, retryable] of cases) {
      await assert.rejects(
        downloadBookMirrorLink(
          (async () =>
            new Response("error", {
              status,
              headers: {
                "content-type": "text/plain",
                "content-length": "5",
                ...(retryable ? { "retry-after": "7200" } : {}),
              },
            })) as unknown as typeof fetch,
          storage,
          mirror,
          { signal: new AbortController().signal, resolver: publicResolver },
        ),
        (error: Error) => {
          assert.equal(error.message, code, String(status));
          assert.equal(providerRetryAfter(error), retryable ? 7200 : undefined, String(status));
          return true;
        },
      );
    }
    for (const [status, code] of [
      [401, "PROVIDER_AUTH"],
      [403, "PROVIDER_AUTH"],
      [404, "PROVIDER_HTTP_4XX"],
      [408, "PROVIDER_TIMEOUT"],
      [429, "RATE_LIMIT"],
      [503, "PROVIDER_HTTP_5XX"],
    ] as const) {
      await assert.rejects(
        getComicsDetailMirrors(
          (async () =>
            new Response("error", {
              status,
              headers: { "content-type": "text/plain", "content-length": "5" },
            })) as unknown as typeof fetch,
          "/comics/signal-harbor-1/",
          new AbortController().signal,
        ),
        (error: Error) => {
          assert.equal(error.message, code, String(status));
          return true;
        },
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("hostname resolution rejects names that resolve to private addresses", async () => {
  await assert.rejects(
    assertPublicHost(new URL("https://internal.example/book.cbz"), async () => ["10.0.0.5"]),
    /UNSAFE_URL/,
  );
  await assert.rejects(
    assertPublicHost(new URL("https://internal.example/book.cbz"), async () => ["::ffff:127.0.0.1"]),
    /UNSAFE_URL/,
  );
  await assert.doesNotReject(
    assertPublicHost(new URL("https://files.example.test/book.cbz"), async () => ["93.184.216.34"]),
  );
  await assert.doesNotReject(
    assertPublicHost(new URL("https://files.example.test/book.cbz"), async () => [
      "2606:4700:4700::1111",
      "104.16.132.229",
    ]),
  );
  await assert.doesNotReject(
    assertPublicHost(new URL("https://www.cloudflare.com/book.cbz"), async () => [
      "2606:4700:3030::ac43:1",
    ]),
  );
  for (const host of [
    "files.example.test",
    "getcomics.org",
    "www.cloudflare.com",
    "104.16.132.229",
    "2606:4700:4700::1111",
    "2a06:98c1:3120::3",
    "::ffff:8.8.8.8",
    "64:ff9b::8.8.8.8",
    "2002:0808:0808::",
  ])
    assert.equal(isPrivateHost(host), false, host);
  for (const host of [
    "127.0.0.1",
    "10.0.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "fc00::1",
    "fe80::1",
  ])
    assert.equal(isPrivateHost(host), true, host);
});

test("DNS failures produce a retryable provider error instead of an unsafe URL", async () => {
  await assert.rejects(
    assertPublicHost(new URL("https://files.example.test/book.cbz"), async () => {
      throw Error("ENOTFOUND");
    }),
    /PROVIDER_DNS/,
  );
  await assert.rejects(
    assertPublicHost(new URL("https://files.example.test/book.cbz"), async () => []),
    /PROVIDER_DNS/,
  );
  const root = await mkdtemp(join(tmpdir(), "mm-dns-failure-"));
  try {
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async () => root,
    } as unknown as Storage;
    await assert.rejects(
      downloadBookMirrorLink(
        (async () => {
          throw Error("fetch should not run after DNS failure");
        }) as unknown as typeof fetch,
        storage,
        {
          kind: "link",
          provider: "direct",
          url: "https://files.example.test/book.cbz",
        },
        {
          signal: new AbortController().signal,
          resolver: async () => {
            throw Error("ENOTFOUND");
          },
        },
      ),
      /PROVIDER_DNS/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

test("mirror downloads use an idle timeout that resets on progress plus an overall bound", async (t) => {
  const previousIdle = process.env.MM_DOWNLOAD_IDLE_MS;
  const previousTotal = process.env.MM_DOWNLOAD_TOTAL_MS;
  const root = await mkdtemp(join(tmpdir(), "mm-mirror-timeout-"));
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    process.env.MM_DOWNLOAD_IDLE_MS = "40";
    process.env.MM_DOWNLOAD_TOTAL_MS = "1000";
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async () => root,
    } as unknown as Storage;
    const data = Buffer.from("PK\x03\x04synthetic");
    const makeHttp = (delays: number[]) => async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (let i = 0; i < data.length; i++) {
              if (delays[i]) await new Promise((ok) => setTimeout(ok, delays[i]));
              controller.enqueue(Uint8Array.from([data[i]]));
            }
            controller.close();
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(data.length) },
        },
      );
    const mirror = {
      kind: "link" as const,
      provider: "direct" as const,
      url: "https://files.example.test/book.cbz",
    };
    const drive = async <T>(promise: Promise<T>) => {
      let settled = false;
      let failure: unknown;
      let value: T | undefined;
      const tracked = promise.then(
        (result) => {
          settled = true;
          value = result;
        },
        (error) => {
          settled = true;
          failure = error;
        },
      );
      for (let step = 0; step < 400 && !settled; step++) {
        t.mock.timers.tick(5);
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((resolve) => setImmediate(resolve));
      }
      await tracked;
      if (failure) throw failure;
      return value as T;
    };
    const downloaded = await drive(
      downloadBookMirrorLink(
        makeHttp(Array(data.length).fill(15)) as unknown as typeof fetch,
        storage,
        mirror,
        { signal: new AbortController().signal, resolver: publicResolver },
      ),
    );
    assert.equal(downloaded.data.equals(data), true);
    await assert.rejects(
      drive(
        downloadBookMirrorLink(
          makeHttp([0, 120, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) as unknown as typeof fetch,
          storage,
          mirror,
          { signal: new AbortController().signal, resolver: publicResolver },
        ),
      ),
      /DOWNLOAD_TIMEOUT/,
    );
    process.env.MM_DOWNLOAD_TOTAL_MS = "60";
    await assert.rejects(
      drive(
        downloadBookMirrorLink(
          makeHttp(Array(data.length).fill(10)) as unknown as typeof fetch,
          storage,
          mirror,
          { signal: new AbortController().signal, resolver: publicResolver },
        ),
      ),
      /DOWNLOAD_TIMEOUT/,
    );
  } finally {
    t.mock.timers.reset();
    if (previousIdle === undefined) delete process.env.MM_DOWNLOAD_IDLE_MS;
    else process.env.MM_DOWNLOAD_IDLE_MS = previousIdle;
    if (previousTotal === undefined) delete process.env.MM_DOWNLOAD_TOTAL_MS;
    else process.env.MM_DOWNLOAD_TOTAL_MS = previousTotal;
    await rm(root, { recursive: true, force: true });
  }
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
