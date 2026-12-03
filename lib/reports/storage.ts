// Private report file storage on local disk (REPORT_STORAGE_DIR, outside /public) and HMAC-signed,
// time-limited download links. A file is only ever served through /api/reports/runs/[id]/download after
// the signature, expiry and the caller's org permission all check out.
import { createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { TaskError } from "@/lib/tasks/runner";

export const STORAGE_DIR = path.resolve(/* turbopackIgnore: true */ process.env.REPORT_STORAGE_DIR || path.join(process.cwd(), "storage", "reports"));
export const FILE_EXPIRY_HOURS = Number(process.env.REPORT_FILE_EXPIRY_HOURS ?? 24);
export const LINK_TTL_SECONDS = Number(process.env.REPORT_LINK_TTL_SECONDS ?? 3600);

/** Storage key → absolute path; refuses anything that would leave the storage folder. */
export function filePath(key: string) {
  if (!/^[a-z0-9][a-z0-9_.-]{0,150}$/i.test(key)) throw new Error("Bad report file key");
  const p = path.join(/* turbopackIgnore: true */ STORAGE_DIR, key);
  if (!p.startsWith(STORAGE_DIR + path.sep)) throw new Error("Bad report file key");
  return p;
}

/** Creates the folder and proves the app can write to it; otherwise a clear, non-retryable error. */
export async function ensureStorage() {
  try {
    await mkdir(STORAGE_DIR, { recursive: true });
    await access(STORAGE_DIR, constants.W_OK);
  } catch (e) {
    throw new TaskError("storage_not_writable", "The report folder on the server is not writable", false,
      `${STORAGE_DIR} (${(e as NodeJS.ErrnoException).code ?? "error"}): mount a volume there owned by the app user, or set REPORT_STORAGE_DIR`);
  }
}

/** "Daily Sales Report - 27 Nov 2026" → "daily-sales-report-27-nov-2026.pdf" (letters, digits, dashes only). */
export function safeFileName(title: string, ext: string) {
  const base = title.normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").toLowerCase().slice(0, 100) || "report";
  return `${base}.${ext.replace(/[^a-z0-9]/gi, "").toLowerCase()}`;
}

function secret() {
  const s = process.env.REPORT_SIGNING_SECRET || process.env.JWT_ACCESS_SECRET;
  if (!s) throw new Error("REPORT_SIGNING_SECRET (or JWT_ACCESS_SECRET) must be set to sign report links");
  return s;
}

const sig = (runId: string, exp: number) => createHmac("sha256", secret()).update(`report:${runId}:${exp}`).digest("base64url");

/** Query string for a download link valid for ttl seconds. */
export function signDownload(runId: bigint | string, ttl = LINK_TTL_SECONDS, now = Date.now()) {
  const exp = Math.floor(now / 1000) + ttl;
  return { exp, sig: sig(String(runId), exp) };
}

export function verifyDownload(runId: bigint | string, exp: number, signature: string, now = Date.now()): "ok" | "expired" | "invalid" {
  if (!Number.isFinite(exp) || !signature) return "invalid";
  const want = Buffer.from(sig(String(runId), exp)), got = Buffer.from(signature);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return "invalid";
  return exp * 1000 < now ? "expired" : "ok";
}

export async function removeFile(key: string | null | undefined) {
  if (key) await rm(filePath(key), { force: true });
}

/** Deletes files in the storage folder older than maxAgeMs that no row points to any more (crash leftovers). */
export async function sweepOrphans(known: Set<string>, maxAgeMs = 2 * 86_400_000) {
  let removed = 0;
  for (const f of await readdir(STORAGE_DIR).catch(() => [] as string[])) {
    if (known.has(f)) continue;
    const full = path.join(/* turbopackIgnore: true */ STORAGE_DIR, f);
    const s = await stat(full).catch(() => null);
    if (s && Date.now() - s.mtimeMs > maxAgeMs) { await rm(full, { force: true }); removed++; }
  }
  return removed;
}
