import { createCipheriv, createECDH, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type VapidKeys = { publicKey: string; privateKey: string; subject: string };
export type PushSubscriptionRecord = { endpoint: string; p256dh: string; auth: string };

const b64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const decode = (value: string) => Buffer.from(value, "base64url");

export async function loadOrCreateVapidKeys(
  runtimeDir = ".runtime",
  subject = process.env.WEB_PUSH_SUBJECT ?? "mailto:owner@localhost.invalid",
): Promise<VapidKeys> {
  const file = join(runtimeDir, "web-push.json");
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<VapidKeys>;
    if (
      typeof parsed.publicKey === "string" &&
      typeof parsed.privateKey === "string" &&
      decode(parsed.publicKey).length === 65 &&
      decode(parsed.privateKey).length > 32
    )
      return { publicKey: parsed.publicKey, privateKey: parsed.privateKey, subject };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw Error("WEB_PUSH_KEYS_INVALID");
  }
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw Error("WEB_PUSH_KEYS_FAILED");
  const publicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]).toString("base64url");
  const privateKey = Buffer.from(
    pair.privateKey.export({ format: "der", type: "pkcs8" }),
  ).toString("base64url");
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(file, JSON.stringify({ publicKey, privateKey }), { mode: 0o600 });
  await chmod(file, 0o600).catch(() => {});
  return { publicKey, privateKey, subject };
}

export function vapidAuthorization(endpoint: string, keys: VapidKeys, nowSeconds = Math.floor(Date.now() / 1000)) {
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = b64url(JSON.stringify({ aud, exp: nowSeconds + 12 * 3600, sub: keys.subject }));
  const key = createPrivateKey({
    key: decode(keys.privateKey),
    format: "der",
    type: "pkcs8",
  });
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${header}.${payload}.${b64url(signature)}, k=${keys.publicKey}`;
}

function hmac(key: Buffer, data: Buffer) {
  return createHmac("sha256", key).update(data).digest();
}

export function encryptWebPush(
  payload: Buffer,
  subscription: Pick<PushSubscriptionRecord, "p256dh" | "auth">,
  options: { salt?: Buffer; ephemeralPrivateKey?: Buffer } = {},
) {
  const uaPublic = decode(subscription.p256dh);
  const authSecret = decode(subscription.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16)
    throw Error("BAD_SUBSCRIPTION");
  const ecdh = createECDH("prime256v1");
  if (options.ephemeralPrivateKey) ecdh.setPrivateKey(options.ephemeralPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublic,
    asPublic,
  ]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const salt = options.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const plaintext = Buffer.concat([payload, Buffer.from([2])]);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, recordSize, Buffer.from([asPublic.length]), asPublic, encrypted]);
}

export function pushPayload(showTitles: boolean, body: string) {
  const text = showTitles
    ? body.replace(/\s+/g, " ").trim().slice(0, 180) || "Media Manager has an update"
    : "Media Manager has an update";
  return JSON.stringify({ title: "Media Manager", body: text, tag: "media-manager", url: "/" });
}

export function validPushEndpoint(endpoint: unknown): string | undefined {
  if (typeof endpoint !== "string" || endpoint.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.port && url.port !== "443") return undefined;
  if (url.hostname.toLowerCase() !== "web.push.apple.com") return undefined;
  if (url.pathname.length <= 1) return undefined;
  return url.toString();
}

export function validSubscription(input: unknown): PushSubscriptionRecord | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = input as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = validPushEndpoint(value.endpoint);
  if (!endpoint) return undefined;
  const p256dh = value.keys?.p256dh;
  const auth = value.keys?.auth;
  if (typeof p256dh !== "string" || typeof auth !== "string") return undefined;
  try {
    if (decode(p256dh).length !== 65 || decode(auth).length !== 16) return undefined;
  } catch {
    return undefined;
  }
  return { endpoint, p256dh, auth };
}

export async function sendWebPush(
  subscription: PushSubscriptionRecord,
  payload: string,
  keys: VapidKeys,
  options: { http?: typeof fetch; nowSeconds?: number } = {},
) {
  const endpoint = validPushEndpoint(subscription.endpoint);
  if (!endpoint) throw Error("BAD_SUBSCRIPTION");
  const http = options.http ?? fetch;
  const body = encryptWebPush(Buffer.from(payload, "utf8"), subscription);
  const response = await http(endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "normal",
      Authorization: vapidAuthorization(endpoint, keys, options.nowSeconds),
    },
    body,
    signal: AbortSignal.timeout(10000),
  });
  if (response.status === 404 || response.status === 410) return { ok: false, expired: true, status: response.status };
  if (!response.ok) return { ok: false, expired: false, status: response.status };
  return { ok: true, expired: false, status: response.status };
}
