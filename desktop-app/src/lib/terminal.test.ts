import { describe, expect, it } from "vitest";
import { decodeTerminalChunk } from "./terminal";

describe("decodeTerminalChunk", () => {
  it("decodes base64 into the original bytes", () => {
    const original = "hello\r\n\u001b[31mred\u001b[0m";
    const encoded = btoa(original);
    const bytes = decodeTerminalChunk(encoded);
    expect(new TextDecoder().decode(bytes)).toBe(original);
  });

  it("preserves bytes that are not valid UTF-8 on their own", () => {
    const bytes = decodeTerminalChunk(btoa("\xff\xfe"));
    expect(Array.from(bytes)).toEqual([0xff, 0xfe]);
  });
});
