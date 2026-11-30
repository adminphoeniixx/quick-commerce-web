import { describe, expect, it } from "vitest";
import { mergeRecipients } from "./settings";

describe("mergeRecipients", () => {
  it("adds defaults, each address once, To beats CC beats BCC", () => {
    const m = mergeRecipients({ to: ["a@x.com"], cc: ["Boss <boss@x.com>"] }, { to: ["Boss <BOSS@x.com>", "c@x.com"], cc: ["a@x.com"], bcc: ["d@x.com", "c@x.com"] });
    expect(m).toEqual({ to: ["a@x.com", "Boss <BOSS@x.com>", "c@x.com"], cc: [], bcc: ["d@x.com"] });
  });
});
