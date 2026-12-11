import { formatBytes, type AttachmentDraft } from "../lib/attachments";
import { Icon } from "./icons";

interface AttachmentTrayProps {
  attachments: AttachmentDraft[];
  onRemove: (id: string) => void;
}

export function AttachmentTray({ attachments, onRemove }: AttachmentTrayProps) {
  if (attachments.length === 0) {
    return null;
  }
  return (
    <div className="attachment-tray" aria-label="Attachments">
      {attachments.map((attachment) => (
        <div className="attachment-chip" key={attachment.id}>
          <span className="attachment-preview" aria-hidden="true">
            {attachment.previewUrl ? (
              <img src={attachment.previewUrl} alt="" />
            ) : (
              <Icon name={attachment.kind === "image" ? "chart" : "file"} size={15} />
            )}
          </span>
          <span className="attachment-meta">
            <span className="attachment-name" title={attachment.path ?? attachment.name}>
              {attachment.name}
            </span>
            <span className="attachment-size">
              {attachment.kind === "image" ? formatBytes(attachment.bytes) : "file"}
            </span>
          </span>
          <button
            type="button"
            className="attachment-remove"
            aria-label={`Remove ${attachment.name}`}
            title={`Remove ${attachment.name}`}
            onClick={() => onRemove(attachment.id)}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
