import { textOf } from "../../lib/protocol";
import { Markdown } from "./Markdown";
import {
  conversationEntries,
  imageCountOf,
  type ExportMeta,
} from "./export";
import type { Entry } from "./transcript";

interface ExportDocumentProps {
  entries: Entry[];
  meta: ExportMeta;
}

/**
 * A print-only copy of the chat.
 *
 * The transcript is virtualized, so printing the live view would only capture
 * the rows currently mounted. This renders every message and is shown only by
 * the `@media print` rules in `styles.css`.
 */
export function ExportDocument({ entries, meta }: ExportDocumentProps) {
  const conversation = conversationEntries(entries);
  const exportedAt = new Date(meta.exportedAt ?? Date.now());

  return (
    <div className="print-document" aria-hidden="true">
      <header className="print-head">
        <h1>Codie chat</h1>
        <dl>
          <div>
            <dt>Session</dt>
            <dd>{meta.sessionId ?? "ephemeral"}</dd>
          </div>
          <div>
            <dt>Directory</dt>
            <dd>{meta.workspace || "unknown"}</dd>
          </div>
          <div>
            <dt>Exported</dt>
            <dd>{exportedAt.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Messages</dt>
            <dd>{conversation.length}</dd>
          </div>
        </dl>
      </header>

      {conversation.map((entry) => {
        const message = entry.message;
        if (message.role === "user") {
          const text = textOf(message.content).trim();
          const images = imageCountOf(message);
          return (
            <article className="print-message print-user" key={entry.key}>
              <div className="print-role">You</div>
              {text ? <div className="print-user-text">{text}</div> : null}
              {images > 0 ? (
                <div className="print-note">
                  [{images} image{images === 1 ? "" : "s"} not included]
                </div>
              ) : null}
            </article>
          );
        }
        if (message.role === "assistant") {
          const text = textOf(message.content);
          return (
            <article className="print-message print-assistant" key={entry.key}>
              <div className="print-role">Codie</div>
              <Markdown
                content={text}
                dark={false}
                streaming={false}
                workspace={meta.workspace}
              />
            </article>
          );
        }
        return null;
      })}
    </div>
  );
}
