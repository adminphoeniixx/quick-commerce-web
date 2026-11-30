import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().url().refine(v => v.startsWith("postgresql://") || v.startsWith("postgres://"), "must be a PostgreSQL URL"),
  REDIS_URL: z.string().url().optional(),
  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  IMPORT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(3),
  IMPORT_MAX_BYTES: z.coerce.number().int().min(1024).max(100 * 1024 * 1024).default(10 * 1024 * 1024),
  IMPORT_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // SMTP + reports (all optional; report emails need SMTP_HOST/SMTP_FROM unless REPORT_EMAIL_DRY_RUN=true)
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_SECURE: z.enum(["true", "false", ""]).optional(),
  SMTP_FROM: z.string().optional(),
  REPORT_CONCURRENCY: z.coerce.number().int().min(1).max(20).optional(),
  REPORT_EMAIL_MAX_RETRIES: z.coerce.number().int().min(1).max(10).optional(),
  REPORT_EMAIL_RETRY_DELAY_MS: z.coerce.number().int().min(100).max(3_600_000).optional(),
  REPORT_EMAIL_DRY_RUN: z.enum(["true", "false", ""]).optional(),
  REPORT_JOB_TIMEOUT_MS: z.coerce.number().int().min(5000).max(3_600_000).optional(),
  REPORT_FILE_EXPIRY_HOURS: z.coerce.number().int().min(1).max(24 * 30).optional(),
  REPORT_DEFAULT_TIMEZONE: z.string().optional().refine((tz) => { if (!tz) return true; try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } }, "must be an IANA timezone like Asia/Kolkata"),
});

export function validateEnvironment(source: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(source);
  if (!result.success) throw new Error(`Invalid environment: ${result.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  if (result.data.NODE_ENV === "production" && !result.data.REDIS_URL) throw new Error("Invalid environment: REDIS_URL is required in production");
  if (result.data.SMTP_HOST && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result.data.SMTP_FROM ?? source.MAIL_FROM ?? ""))
    throw new Error("Invalid environment: SMTP_FROM must be the sender email address when SMTP_HOST is set");
  return result.data;
}
