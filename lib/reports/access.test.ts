import { describe, expect, it } from "vitest";
import { UnrecoverableError } from "bullmq";
import { roleHasPermission } from "@/lib/rbac/permissions";
import { processReportsJob } from "./service";

describe("report admin access", () => {
  it("only owners and org admins may manage reports, schedules and email", () => {
    expect(roleHasPermission("OWNER", "report:manage")).toBe(true);
    expect(roleHasPermission("ORG_ADMIN", "report:manage")).toBe(true);
    expect(roleHasPermission("ANALYST", "report:manage")).toBe(false);
    expect(roleHasPermission("VIEWER", "report:manage")).toBe(false);
  });
});

describe("queue processor", () => {
  it("turns a permanent error into UnrecoverableError so BullMQ does not retry it", async () => {
    await expect(processReportsJob("no-such-job", {})).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
