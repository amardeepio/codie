import { describe, expect, it } from "vitest";
import {
  addAttachments,
  draftFromPath,
  formatBytes,
  isImageName,
  MAX_ATTACHMENTS,
  removeAttachment,
  toAttachmentInputs,
  type AttachmentDraft,
} from "./attachments";

function image(id: string, bytes = 10): AttachmentDraft {
  return {
    id,
    kind: "image",
    name: `${id}.png`,
    data: `data-${id}`,
    mimeType: "image/png",
    bytes,
  };
}

describe("attachment helpers", () => {
  it("recognises image names", () => {
    expect(isImageName("chart.svg")).toBe(true);
    expect(isImageName("chart.PNG")).toBe(true);
    expect(isImageName("notes.txt")).toBe(false);
  });

  it("formats sizes for the tray", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatBytes(0)).toBe("");
  });

  it("dedupes paths and drops duplicates", () => {
    const first = addAttachments([], [draftFromPath("/work/src/main.ts")]).next;
    const second = addAttachments(first, [draftFromPath("/work/src/main.ts")]).next;
    expect(second).toHaveLength(1);
  });

  it("caps the number of attachments", () => {
    const incoming = Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, index) =>
      draftFromPath(`/work/file-${index}.txt`),
    );
    const result = addAttachments([], incoming);
    expect(result.next).toHaveLength(MAX_ATTACHMENTS);
    expect(result.error).toContain("At most");
  });

  it("rejects an aggregate payload over the cap", () => {
    const huge = image("huge", 41 * 1024 * 1024);
    const result = addAttachments([], [huge]);
    expect(result.next).toHaveLength(0);
    expect(result.error).toContain("total");
  });

  it("maps drafts to RPC inputs and removes by id", () => {
    const drafts = [draftFromPath("/work/a.ts"), image("clip")];
    expect(toAttachmentInputs(drafts)).toEqual([
      { kind: "path", path: "/work/a.ts" },
      { kind: "image", data: "data-clip", mimeType: "image/png", name: "clip.png" },
    ]);
    expect(removeAttachment(drafts, "clip").map((item) => item.id)).toEqual([
      drafts[0].id,
    ]);
  });
});
