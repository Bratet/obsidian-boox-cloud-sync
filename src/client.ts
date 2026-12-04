import type { Manifest } from "./types";
import type { Session } from "./credentials";
import { assembleSources, type Snapshot, type CloudObject, type CloudDoc } from "./manifest";
import { XMLParser } from "fast-xml-parser";
import { renderHandwritingRef } from "./handwriting";

export interface HttpRequest { url: string; method: string; headers: Record<string, string>; body?: string }
export interface HttpResponse { status: number; text: string; arrayBuffer: ArrayBuffer }
export type HttpTransport = (req: HttpRequest) => Promise<HttpResponse>;
export class BooxApiError extends Error {
  constructor(public status: number, message: string) { super(message); this.name = "BooxApiError"; }
}
export const HOSTS: Record<string, string> = {
  eur: "eur.boox.com",
  push: "push.boox.com",
  cn: "send2boox.com",
};
export const REGION_LABELS: Record<string, string> = {
  eur: "Europe (eur.boox.com)",
  push: "Global (push.boox.com)",
  cn: "China (send2boox.com)",
};
const xml = new XMLParser({ ignoreAttributes: true, parseTagValue: false, processEntities: true,
  isArray: name => name === "Contents" });
const encodeKey = (s: string) => s.split("/").map(encodeURIComponent).join("/");
const REQUEST_TIMEOUT_MS = 120_000;
const BLOB_CACHE_BYTES = 32 * 1024 * 1024;
interface StorageCredentials {
  buckets: Record<string, { bucket: string; aliEndpoint: string }>;
  sts: { AccessKeyId: string; AccessKeySecret: string; SecurityToken: string };
  until: number;
}
interface ChangeFeed {
  results: { id?: string; doc?: CloudDoc; changes?: unknown[]; deleted?: boolean; removed?: boolean }[];
  last_seq: string;
}
interface StorageListing {
  IsTruncated: string;
  Contents?: { Key: string; Size: string; ETag?: string; LastModified?: string }[];
  NextMarker?: string;
}
export async function ossSignature(secret: string, bucket: string, key: string, date: string, token: string): Promise<string> {
  const bytes = new TextEncoder();
  const material = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const data = `GET\n\n\n${date}\nx-oss-security-token:${token}\n/${bucket}/${key}`;
  const signature = await crypto.subtle.sign("HMAC", material, bytes.encode(data));
  return btoa(Array.from(new Uint8Array(signature), b => String.fromCharCode(b)).join(""));
}
export class BooxClient {
  private host: string;
  private cookie = "";
  private credentials: StorageCredentials | null = null;
  private credentialsLoading: Promise<StorageCredentials> | null = null;
  private manifest: Manifest | null = null;
  private objects: CloudObject[] = [];
  private objectsByNotebook = new Map<string, CloudObject[]>();
  private uid = "";
  private blobs = new Map<string, ArrayBuffer>();
  private pendingBlobs = new Map<string, Promise<ArrayBuffer>>();
  private blobBytes = 0;
  constructor(region: string, private transport: HttpTransport, private token = "", private progress: (message: string) => void = () => {}) {
    if (!HOSTS[region]) throw new Error(`Unsupported BOOX region. Choose one of: ${Object.keys(HOSTS).join(", ")}.`);
    this.host = HOSTS[region];
  }
  // `what` names the operation for error messages, e.g. "reading your BOOX account".
  private async request(req: HttpRequest, what: string): Promise<HttpResponse> {
    for (let attempt = 0; ; attempt++) {
      let timer: number | undefined;
      // requestUrl has no cancellation API. Bound our wait; a late transport
      // response is ignored and cannot enter the blob cache after this fails.
      const r = await Promise.race([
        this.transport(req).catch((e: unknown) => {
          const detail = (e instanceof Error ? e.message : String(e)).replace(/\.$/, "");
          throw new Error(`Could not reach BOOX while ${what}: ${detail}. Check your internet connection, then try again.`);
        }),
        new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error(`BOOX request timed out after two minutes while ${what}. Check your internet connection, then try again.`)), REQUEST_TIMEOUT_MS); }),
      ]).finally(() => window.clearTimeout(timer));
      if (req.method === "GET" && [429, 502, 503, 504].includes(r.status) && attempt < 2) {
        await new Promise(resolve => window.setTimeout(resolve, 500 * (attempt + 1))); continue;
      }
      if (r.status < 200 || r.status >= 300) throw new BooxApiError(r.status, this.failure(r.status, req, what));
      return r;
    }
  }
  private failure(status: number, req: HttpRequest, what: string): string {
    const storage = !req.url.startsWith(`https://${this.host}/`);
    const service = storage ? "BOOX cloud storage" : "BOOX";
    if (status === 401 && !storage && req.headers.Authorization)
      return `Your BOOX login expired or was revoked (HTTP 401) while ${what}. Connect your BOOX account again in settings.`;
    if (status === 401 || status === 403) {
      if (storage) return `BOOX cloud storage refused access (HTTP ${status}) while ${what}. Try syncing again; if this keeps happening, connect your BOOX account again in settings.`;
      if (req.headers.Authorization || req.headers.Cookie) return `BOOX refused access (HTTP ${status}) while ${what}. Try again later; if this keeps happening, connect your BOOX account again in settings.`;
      return `BOOX refused the request (HTTP ${status}) while ${what}. Check your email address, code, and region, then try again.`;
    }
    if (status === 404) return storage
      ? `BOOX cloud storage has no file at this location (HTTP 404) while ${what}. It may have been deleted on BOOX; sync again to refresh the file list.`
      : `BOOX did not recognize the request (HTTP 404) while ${what}. Check that the selected region matches your account.`;
    if (status === 429) return `${service} is limiting requests (HTTP 429) while ${what}. Wait a few minutes, then try again.`;
    if (status >= 500) return `${service} had a server error (HTTP ${status}) while ${what}. This is usually temporary; try again later.`;
    return `${service} returned an unexpected response (HTTP ${status}) while ${what}. Try again later.`;
  }
  private async api<T = unknown>(path: string, what: string, body?: object, rejected?: string): Promise<{ data: T; result_code?: unknown }> {
    const r = await this.request({ url: `https://${this.host}/api/1/${path}`, method: body ? "POST" : "GET",
      headers: { ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}), ...(body ? { "Content-Type": "application/json;charset=utf-8" } : {}) },
      body: body ? JSON.stringify(body) : undefined }, what);
    let parsed: unknown;
    try { parsed = JSON.parse(r.text); } catch { throw new Error(`BOOX returned an unreadable response while ${what}. Try again later.`); }
    const value = parsed as { data: T; result_code?: unknown };
    if (!value || (value.result_code != null && value.result_code !== 0)) {
      // Only a numeric result code is shown; the upstream body may contain private data.
      const code = typeof value?.result_code === "number" ? ` (BOOX code ${value.result_code})` : "";
      throw new BooxApiError(r.status, rejected ? `${rejected}${code}.`
        : `BOOX rejected the request while ${what}${code}. Try again later; if this keeps happening, connect your BOOX account again in settings.`);
    }
    return value;
  }
  async sendCode(account: string): Promise<void> {
    const normalized = account.trim();
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized);
    const phone = normalized.replace(/[\s-]/g, "");
    if (!isEmail && !/^\+?\d{6,15}$/.test(phone)) throw new Error("Enter a valid BOOX account email address or phone number.");
    const mobi = isEmail ? normalized : phone;
    const what = "requesting a verification code";
    const rejected = "BOOX rejected the request to send a verification code. Check the email address or phone number and region, then try again";
    try { await this.api("users/sendVerifyCode", what, { mobi }, rejected); }
    catch (e) { if (e instanceof BooxApiError && [404, 405].includes(e.status)) await this.api("users/sendMobileCode", what, { mobi }, rejected); else throw e; }
  }
  async login(account: string, code: string, region: string): Promise<Session> {
    if (!/^\d{6}$/.test(code)) throw new Error("Enter the six-digit verification code.");
    const normalized = account.trim();
    const mobi = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : normalized.replace(/[\s-]/g, "");
    const response = await this.api<{ token: string }>("users/signupByPhoneOrEmail", "verifying the code", { mobi, code },
      "BOOX rejected the verification code. Check that the code is current and the region matches your account, or request a new code");
    if (!response.data?.token) throw new Error("BOOX accepted the code but did not return a login session. Request a new code and try again.");
    this.token = response.data.token;
    const profile = await this.me();
    return { region, email: profile.email || normalized, uid: String(profile.uid), token: this.token };
  }
  async me(): Promise<{ uid: string; email?: string; phone?: string; nickname?: string }> {
    const result = (await this.api<{ uid: string; email?: string; phone?: string; nickname?: string }>("users/me", "reading your BOOX account")).data;
    if (!result?.uid) throw new Error("BOOX did not return an account ID while reading your BOOX account. Try again later; if this keeps happening, connect your BOOX account again in settings.");
    this.uid = String(result.uid); return result;
  }
  private async channel(kind: string, suffix: string): Promise<CloudDoc[]> {
    const docs = new Map<string, CloudDoc>(); let since = "0";
    const stopped = "sync stopped before changing local files";
    for (;;) {
      if (!this.cookie) {
        const data = (await this.api<{ session_id: string; cookie_name?: string }>("users/syncToken", "starting a BOOX sync session")).data;
        if (!data?.session_id || !/^[\w-]+$/.test(data.cookie_name || "SyncGatewaySession") || /[\r\n;]/.test(data.session_id))
          throw new Error("BOOX returned an invalid sync session. Try syncing again; if this keeps happening, connect your BOOX account again in settings.");
        this.cookie = `${data.cookie_name || "SyncGatewaySession"}=${data.session_id}`;
      }
      const q = new URLSearchParams({ filter: "sync_gateway/bychannel", channels: `${this.uid}-${suffix}`, include_docs: "true", style: "all_docs", since, limit: "1000" });
      const req = { url: `https://${this.host}/neocloud/_changes?${q}`, method: "GET", headers: { Cookie: this.cookie, Accept: "application/json" } };
      let r;
      try { r = await this.request(req, `reading BOOX ${kind}`); } catch (e) {
        if (!(e instanceof BooxApiError) || e.status !== 401) throw e;
        this.cookie = "";
        throw new Error(`BOOX rejected the sync session (HTTP 401) while reading BOOX ${kind}. Sync again to start a new session; if this keeps happening, connect your BOOX account again in settings.`);
      }
      let parsed: unknown;
      try { parsed = JSON.parse(r.text); } catch { throw new Error(`BOOX returned an unreadable ${kind} change feed; ${stopped}. Try again later.`); }
      const data = parsed as ChangeFeed;
      if (!Array.isArray(data?.results) || data.last_seq == null) throw new Error(`BOOX returned an incomplete ${kind} change feed; ${stopped}. Try again later.`);
      for (const row of data.results) {
        const id = row.id || row.doc?._id;
        if (!id) throw new Error(`BOOX returned a ${kind} change without a document ID; ${stopped}. Try again later.`);
        // Sync Gateway emits principal/access changes with no document or revisions.
        // They advance the sequence but are not missing user content.
        if (/^_(user|role)\//.test(id) && !row.doc && Array.isArray(row.changes) && row.changes.length === 0) continue;
        if (row.deleted || row.removed || row.doc?._deleted) docs.delete(id);
        else if (row.doc) docs.set(id, row.doc);
        else throw new Error(`BOOX returned a ${kind} change for document ${id} without its contents; ${stopped}. Try again later.`);
      }
      if (data.results.length < 1000) break;
      const next = String(data.last_seq);
      if (next === since) throw new Error(`BOOX ${kind} change feed stopped advancing at sequence ${since}; sync stopped to avoid an endless loop. Try again later.`);
      since = next;
    }
    return [...docs.values()];
  }
  private async storageCredentials(): Promise<StorageCredentials> {
    if (this.credentials && this.credentials.until > Date.now()) return this.credentials;
    if (!this.credentialsLoading) {
      this.credentialsLoading = Promise.all([
        this.api<StorageCredentials["buckets"]>("config/buckets", "loading BOOX cloud storage settings"),
        this.api<StorageCredentials["sts"]>("config/stss", "loading BOOX cloud storage access"),
      ])
        .then(([buckets, sts]) => this.credentials = { buckets: buckets.data, sts: sts.data, until: Date.now() + 25 * 60_000 })
        .finally(() => { this.credentialsLoading = null; });
    }
    return this.credentialsLoading;
  }
  private async oss(key: string, what: string, query = "", logicalBucket = "onyx-cloud", refresh = true): Promise<HttpResponse> {
    const credentials = await this.storageCredentials();
    const { buckets, sts } = credentials;
    const info = buckets?.[logicalBucket] ?? Object.values(buckets ?? {}).find(b => b.bucket === logicalBucket);
    if (!info?.bucket || !info?.aliEndpoint || !sts?.AccessKeySecret || !sts?.SecurityToken)
      throw new Error(`BOOX returned incomplete cloud storage settings for bucket "${logicalBucket}" while ${what}. Try again later.`);
    const endpoint = String(info.aliEndpoint).replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (!/^[a-z0-9.-]+\.aliyuncs\.com$/i.test(endpoint) || !/^[a-z0-9-]+$/.test(info.bucket))
      throw new Error(`BOOX returned an unrecognized cloud storage address (${endpoint.slice(0, 100)}) while ${what}; sync stopped before sending storage credentials to it.`);
    const date = new Date().toUTCString();
    const signature = await ossSignature(sts.AccessKeySecret, info.bucket, key, date, sts.SecurityToken);
    try {
      return await this.request({ url: `https://${info.bucket}.${endpoint}/${encodeKey(key)}${query ? `?${query}` : ""}`, method: "GET",
        headers: { Date: date, "x-oss-security-token": sts.SecurityToken, Authorization: `OSS ${sts.AccessKeyId}:${signature}` } }, what);
    } catch (e) {
      if (refresh && e instanceof BooxApiError && e.status === 403) {
        if (this.credentials === credentials) this.credentials = null;
        return this.oss(key, what, query, logicalBucket, false);
      }
      throw e;
    }
  }
  private async listObjects(): Promise<CloudObject[]> {
    const out: CloudObject[] = []; let marker = "";
    const stopped = "sync stopped before changing local files";
    for (;;) {
      const query = new URLSearchParams({ prefix: `${this.uid}/`, "max-keys": "1000", marker });
      const r = await this.oss("", "listing BOOX cloud files", query.toString());
      if (/<!DOCTYPE|<!ENTITY/i.test(r.text)) throw new Error(`BOOX cloud storage returned a file list with an unexpected XML declaration; ${stopped}. Try again later.`);
      const parsed: unknown = xml.parse(r.text);
      const listing = parsed as { ListBucketResult: StorageListing };
      const root = listing.ListBucketResult;
      if (!root || !["true", "false"].includes(root.IsTruncated)) throw new Error(`BOOX cloud storage returned an incomplete file list; ${stopped}. Try again later.`);
      for (const item of root.Contents ?? []) {
        if (typeof item.Key !== "string" || !Number.isFinite(Number(item.Size))) throw new Error(`BOOX cloud storage listed a file without a valid name or size; ${stopped}. Try again later.`);
        out.push({ key: item.Key, size: Number(item.Size), etag: item.ETag, modified: item.LastModified });
      }
      if (root.IsTruncated !== "true") break;
      const next = root.NextMarker || out[out.length - 1]?.key;
      if (!next || next === marker) throw new Error(`BOOX cloud storage file list stopped advancing after ${out.length} files; sync stopped to avoid an endless loop. Try again later.`);
      marker = next;
    }
    return out;
  }
  async sources(): Promise<Manifest> {
    this.progress("Reading BOOX account…"); await this.me();
    const docs: Snapshot = { notes: [], library: [], messages: [], calendar: [] };
    for (const [kind, suffix] of Object.entries({ notes: "NOTE_TREE", library: "READER_LIBRARY", messages: "MESSAGE", calendar: "CALENDAR_TREE" })) {
      this.progress(`Reading BOOX ${kind}…`); docs[kind as keyof Snapshot] = await this.channel(kind, suffix);
    }
    this.progress("Listing BOOX cloud files…"); this.objects = await this.listObjects();
    this.objectsByNotebook.clear();
    for (const obj of this.objects) {
      const [owner, kind, id] = obj.key.split("/");
      if (owner !== this.uid || !id || !["note", "calendar"].includes(kind)) continue;
      const key = `${kind}/${id}`;
      const group = this.objectsByNotebook.get(key) ?? [];
      group.push(obj); this.objectsByNotebook.set(key, group);
    }
    this.manifest = assembleSources(this.uid, docs, this.objects);
    return this.manifest;
  }
  private async raw(key: string, bucket = "onyx-cloud"): Promise<ArrayBuffer> {
    const cacheKey = `${bucket}/${key}`;
    const cached = this.blobs.get(cacheKey);
    if (cached) {
      this.blobs.delete(cacheKey); this.blobs.set(cacheKey, cached);
      return cached;
    }
    const pending = this.pendingBlobs.get(cacheKey); if (pending) return pending;
    const download = this.oss(key, `downloading ${key}`, "", bucket).then(response => {
      const data = response.arrayBuffer;
      // Evict only the least recently used entries. An oversized attachment
      // bypasses the cache instead of flushing reusable handwriting metadata.
      if (data.byteLength <= BLOB_CACHE_BYTES) {
        while (this.blobBytes + data.byteLength > BLOB_CACHE_BYTES) {
          const oldest = this.blobs.keys().next().value!;
          this.blobBytes -= this.blobs.get(oldest)!.byteLength; this.blobs.delete(oldest);
        }
        this.blobs.set(cacheKey, data); this.blobBytes += data.byteLength;
      }
      return data;
    }).finally(() => { this.pendingBlobs.delete(cacheKey); });
    this.pendingBlobs.set(cacheKey, download);
    return download;
  }
  async object(ref: string): Promise<ArrayBuffer> {
    if (!this.manifest) throw new Error("Cannot download before the BOOX file list is loaded. Sync again.");
    const rendered = await renderHandwritingRef(ref, this.manifest, (kind, id) => this.objectsByNotebook.get(`${kind}/${id}`) ?? [], k => this.raw(k), this.progress);
    if (rendered) return rendered;
    const file = this.manifest.files.find(f => f.key === ref);
    if (!file) throw new Error("This file is no longer in the BOOX file list; it may have been moved or deleted. Sync again to refresh the list.");
    return this.raw(ref, file.bucket);
  }
}
