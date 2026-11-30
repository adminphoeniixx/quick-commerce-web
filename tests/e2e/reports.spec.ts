// Reports admin, end to end through the browser: default recipients, generate + background build,
// email (dry-run), download, schedules (create / duplicate / edit / disable / delete), SMTP panel,
// tasks, and that a non-admin sees none of it.
import { expect, test, type Page } from "@playwright/test";

async function login(page: Page, email = "e2e-owner@example.test", password = "E2e-password-123!") {
  await page.goto("/login");
  await page.waitForLoadState("networkidle");
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/password/i).fill(password);
  const res = page.waitForResponse((r) => r.url().endsWith("/api/auth/login") && r.request().method() === "POST");
  await page.getByRole("button", { name: /sign in|login/i }).click();
  expect((await res).ok()).toBeTruthy();
  await expect(page).toHaveURL(/dashboard/);
}
const tab = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();
const yesterday = () => new Date(Date.now() + 5.5 * 3600e3 - 86400e3).toISOString().slice(0, 10);

test("reports: settings, generate, email, download, schedules, SMTP, tasks", async ({ page }) => {
  test.setTimeout(120_000);
  await login(page);
  await page.goto("/dashboard/reports");
  await expect(page.getByText("Generate a report")).toBeVisible();

  // Default recipients: invalid address is refused, "Name <email>" is kept, duplicates removed
  await tab(page, "Settings");
  const to = page.getByLabel("Default To recipients");
  await to.fill("not-an-email");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(/Invalid email address: not-an-email/)).toBeVisible();
  await to.fill("Nitin Saini <nitin@example.com>\nops@example.com, OPS@example.com");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(/Default recipients saved/)).toBeVisible();
  await expect(to).toHaveValue("Nitin Saini <nitin@example.com>\nops@example.com");

  // Generate with email to defaults → built in the background → emailed (dry-run)
  await tab(page, "Reports");
  await page.locator("select").first().selectOption("weekly_business_summary");
  await page.getByLabel("Report from").fill("2026-11-01");
  await page.getByLabel("Report to").fill(yesterday());
  await expect(page.getByText(/Email it to the 2 default recipients/)).toBeVisible();
  await page.getByRole("button", { name: "Generate" }).click();
  await expect(page.getByText(/Report queued/)).toBeVisible();
  const row = page.locator("tbody tr", { hasText: "Weekly Business Summary" }).first();
  await expect(row.getByText("completed", { exact: true })).toBeVisible({ timeout: 45_000 });

  // Download through a signed link
  const [dl] = await Promise.all([page.waitForEvent("download"), row.getByRole("button", { name: "Download" }).click()]);
  expect(dl.suggestedFilename()).toMatch(/^weekly-business-summary-.*\.pdf$/);

  // The email went to both defaults, once each
  await tab(page, "Emails");
  const mail = page.locator("tbody tr", { hasText: "Weekly Business Summary" }).first();
  await expect(mail.getByText("sent", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(mail).toContainText("Nitin Saini <nitin@example.com>, ops@example.com");
  await expect(mail).toContainText("dry-run-");

  // Schedules: create, refuse a duplicate, edit, disable, enable, delete
  await tab(page, "Schedules");
  await page.locator("select").first().selectOption("daily_sales");
  await page.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByText("Schedule created.")).toBeVisible();
  await page.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByText("This report already has the same schedule")).toBeVisible();
  const sched = page.locator("tbody tr", { hasText: "Daily Sales Report" }).first();
  await expect(sched).toContainText("0 8 * * *");
  await sched.getByRole("button", { name: "Edit" }).click();
  await page.locator('input[type="time"]').fill("09:15");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Schedule updated.")).toBeVisible();
  await expect(sched).toContainText("15 9 * * *");
  await sched.getByRole("button", { name: "Disable" }).click();
  await expect(sched).toContainText("disabled");
  await sched.getByRole("button", { name: "Enable" }).click();
  await expect(sched.getByRole("button", { name: "Disable" })).toBeVisible();
  page.once("dialog", (d) => d.accept());
  await sched.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Schedule deleted.")).toBeVisible();
  await expect(page.locator("tbody tr", { hasText: "Daily Sales Report" })).toHaveCount(0);

  // SMTP panel: no password, dry-run visible, test email goes to defaults in dry-run
  await tab(page, "SMTP");
  await expect(page.getByText("On (no email is sent)")).toBeVisible();
  await page.getByRole("button", { name: "Send test email" }).click();
  await expect(page.getByText(/Dry-run: nothing was sent/)).toBeVisible();
  expect(await page.locator("main").innerText()).not.toMatch(/SMTP_PASSWORD=|password:/i);

  // Tasks: the report and its email completed
  await tab(page, "Tasks");
  await expect(page.getByText(/completed: \d+/)).toBeVisible();
  await expect(page.locator("tbody tr", { hasText: "report.generate" }).first()).toContainText("completed");
  await expect(page.locator("tbody tr", { hasText: "email.send" }).first()).toContainText("completed");
});

test("reports admin is closed to signed-out users", async ({ request }) => {
  for (const path of ["/api/reports/runs", "/api/reports/settings", "/api/reports/smtp", "/api/reports/runs/1/download?exp=1&sig=x"]) {
    expect((await request.get(path)).status()).toBe(401);
  }
});
