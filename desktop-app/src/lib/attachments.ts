import type { AttachmentInput } from "./ipc";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 40 * 1024 * 1024;
export const MAX_ATTACHMENTS = 20;

export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "svg"] as const;

export interface AttachmentDraft {
  id: string;
  kind: "path" | "image";
  name: string;
  /** Absolute or workspace-relative path for `kind: "path"`. */
  path?: string;
  /** Base64 payload for `kind: "image"`. */
  data?: string;
  mimeType?: string;
  bytes: number;
  /** Object URL used for the thumbnail; revoked when removed. */
  previewUrl?: string;
}

let sequence = 0;

function nextId(): string {
  sequence += 1;
  return `attachment-${Date.now()}-${sequence}`;
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

export function isImageName(name: string): boolean {
  return (IMAGE_EXTENSIONS as readonly string[]).includes(extensionOf(name));
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) {
    return "";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function draftFromPath(path: string): AttachmentDraft {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  return {
    id: nextId(),
    kind: "path",
    name,
    path,
    bytes: 0,
  };
}

/** Converts a browser File (paste or drop) into an inline image attachment. */
export async function draftFromFile(file: File): Promise<AttachmentDraft> {
  const mimeType = mimeTypeForFile(file);
  if (!mimeType.startsWith("image/")) {
    throw new Error(`${file.name || "file"} is not an image`);
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      `${file.name || "image"} is larger than ${formatBytes(MAX_ATTACHMENT_BYTES)}`,
    );
  }
  const dataUrl = await readAsDataUrl(file);
  const comma = dataUrl.indexOf(",");
  const data = comma === -1 ? "" : dataUrl.slice(comma + 1);
  return {
    id: nextId(),
    kind: "image",
    name: file.name || `pasted-${Date.now()}.png`,
    data,
    mimeType,
    bytes: file.size,
    // A blob URL keeps the base64 payload from being duplicated in the DOM.
    previewUrl: URL.createObjectURL(file),
  };
}

export function mimeTypeForName(name: string): string {
  switch (extensionOf(name)) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}

/**
 * Merges new drafts, dropping duplicates by path or by image payload, and
 * enforces the same count and aggregate limits as the sidecar.
 */
export function addAttachments(
  current: AttachmentDraft[],
  incoming: AttachmentDraft[],
): { next: AttachmentDraft[]; error: string | null } {
  const next = [...current];
  for (const draft of incoming) {
    const duplicate = next.some((item) =>
      draft.kind === "path"
        ? item.kind === "path" && item.path === draft.path
        : item.kind === "image" && item.data === draft.data,
    );
    if (duplicate) {
      revokePreview(draft);
      continue;
    }
    next.push(draft);
  }
  if (next.length > MAX_ATTACHMENTS) {
    for (const draft of next.slice(MAX_ATTACHMENTS)) {
      revokePreview(draft);
    }
    return {
      next: next.slice(0, MAX_ATTACHMENTS),
      error: `At most ${MAX_ATTACHMENTS} attachments per message.`,
    };
  }
  const total = next.reduce((sum, item) => sum + (item.kind === "image" ? item.bytes : 0), 0);
  if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
    return {
      next: current,
      error: `Attachments total more than ${formatBytes(MAX_TOTAL_ATTACHMENT_BYTES)}.`,
    };
  }
  return { next, error: null };
}

export function removeAttachment(
  current: AttachmentDraft[],
  id: string,
): AttachmentDraft[] {
  const removed = current.find((item) => item.id === id);
  if (removed) {
    revokePreview(removed);
  }
  return current.filter((item) => item.id !== id);
}

export function toAttachmentInputs(drafts: AttachmentDraft[]): AttachmentInput[] {
  return drafts.map((draft) =>
    draft.kind === "path"
      ? { kind: "path" as const, path: draft.path ?? "" }
      : {
          kind: "image" as const,
          data: draft.data ?? "",
          mimeType: draft.mimeType ?? "image/png",
          name: draft.name,
        },
  );
}

export function revokePreview(draft: AttachmentDraft): void {
  if (draft.previewUrl?.startsWith("blob:")) {
    URL.revokeObjectURL(draft.previewUrl);
  }
}

function mimeTypeForFile(file: File): string {
  return file.type || mimeTypeForName(file.name);
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("could not read the pasted image"));
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(file);
  });
}
