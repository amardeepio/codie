import { beforeEach, describe, expect, it } from "vitest";
import {
  baseName,
  loadEditorSession,
  loadFilesSession,
  saveEditorSession,
  saveFilesSession,
} from "./files";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: memoryStorage(),
  });
});

describe("files session", () => {
  it("round-trips tree state per workspace", () => {
    saveFilesSession("/work/app", { expanded: ["src"], showIgnored: true });

    expect(loadFilesSession("/work/app")).toEqual({
      expanded: ["src"],
      showIgnored: true,
    });
    expect(loadFilesSession("/work/other")).toBeNull();
  });

  it("ignores malformed storage instead of throwing", () => {
    localStorage.setItem("codie.files.session.%2Fwork%2Fapp", "{not json");
    expect(loadFilesSession("/work/app")).toBeNull();
  });
});

describe("editor session", () => {
  it("round-trips open tabs per workspace", () => {
    saveEditorSession("/work/app", {
      paths: ["src/main.ts", "README.md"],
      activePath: "src/main.ts",
      showChat: false,
      wordWrap: true,
    });

    expect(loadEditorSession("/work/app")).toEqual({
      paths: ["src/main.ts", "README.md"],
      activePath: "src/main.ts",
      showChat: false,
      wordWrap: true,
    });
    expect(loadEditorSession("/work/other")).toBeNull();
  });

  it("migrates tabs stored with the old tree session", () => {
    localStorage.setItem(
      "codie.files.session.%2Fwork%2Fapp",
      JSON.stringify({
        paths: ["src/main.ts"],
        activePath: "src/main.ts",
        expanded: ["src"],
        showTree: false,
        showIgnored: false,
      }),
    );

    expect(loadEditorSession("/work/app")).toEqual({
      paths: ["src/main.ts"],
      activePath: "src/main.ts",
      showChat: false,
      wordWrap: false,
    });
  });

  it("extracts the last path segment", () => {
    expect(baseName("src/components/FileEditor.tsx")).toBe("FileEditor.tsx");
    expect(baseName("src\\win\\path.ts")).toBe("path.ts");
    expect(baseName("")).toBe("");
  });
});
