// Org-wide report email settings (admin): default To / CC / BCC added to every report email.
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { cleanRecipients } from "@/lib/mailer";
import { TaskError } from "@/lib/tasks/runner";

export interface RecipientLists { to: string[]; cc: string[]; bcc: string[] }

export async function getReportSettings(orgId: bigint): Promise<RecipientLists> {
  const s = await prisma.reportSettings.findUnique({ where: { orgId } });
  return { to: (s?.to as string[]) ?? [], cc: (s?.cc as string[]) ?? [], bcc: (s?.bcc as string[]) ?? [] };
}

export async function updateReportSettings(orgId: bigint, userId: bigint, input: { to?: unknown; cc?: unknown; bcc?: unknown }): Promise<RecipientLists> {
  const to = cleanRecipients(input.to ?? []), cc = cleanRecipients(input.cc ?? []), bcc = cleanRecipients(input.bcc ?? []);
  const bad = [...to.invalid, ...cc.invalid, ...bcc.invalid];
  if (bad.length) throw new TaskError("invalid_recipient", `Invalid email address: ${bad.join(", ")}`, false);
  if (to.ok.length + cc.ok.length + bcc.ok.length > 50) throw new TaskError("too_many_recipients", "At most 50 default recipients", false);
  const data = { to: to.ok, cc: cc.ok, bcc: bcc.ok, updatedBy: userId };
  await prisma.reportSettings.upsert({ where: { orgId }, create: { orgId, ...data }, update: data });
  await writeAudit({ orgId, userId, action: "report.settings_updated", meta: { to: to.ok.length, cc: cc.ok.length, bcc: bcc.ok.length } });
  return { to: to.ok, cc: cc.ok, bcc: bcc.ok };
}

/**
 * Report-specific recipients + the org defaults, each address once. An address keeps the strongest
 * slot it appears in (To beats CC beats BCC), so nobody gets the same email twice.
 */
export function mergeRecipients(a: Partial<RecipientLists>, b: Partial<RecipientLists>): RecipientLists {
  const key = (s: string) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase();
  const seen = new Set<string>();
  const take = (...lists: (string[] | undefined)[]) => lists.flat().filter((x): x is string => !!x).filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; });
  const to = take(a.to, b.to), cc = take(a.cc, b.cc), bcc = take(a.bcc, b.bcc);
  return { to, cc, bcc };
}
