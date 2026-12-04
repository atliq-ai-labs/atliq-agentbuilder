import { Fragment, type ReactNode } from "react";
import { KeyValue, Page, PageHeader, Panel, Section } from "@atliq/ui";
import { useVersionInfo } from "@/api/queries";
import { ErrorState, useDocumentTitle } from "@/components/common";
import limitations from "../../../docs/known-limitations.md?raw";

/** Bold and code spans of the small Markdown subset the limitations page uses. */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) out.push(text.slice(last, i));
    const token = m[0];
    out.push(token.startsWith("**") ? <strong key={i}>{token.slice(2, -2)}</strong> : <code key={i} className="cx-code">{token.slice(1, -1)}</code>);
    last = i + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export interface Block {
  kind: "h1" | "h2" | "p" | "ol" | "ul";
  items: string[];
}

/** Headings, paragraphs, numbered and bullet lists (with wrapped continuation lines). */
export function parseMarkdown(source: string): Block[] {
  const blocks: Block[] = [];
  let list: Block | null = null;
  for (const raw of source.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) {
      list = null;
      continue;
    }
    const ordered = /^\d+\.\s/.test(line);
    const bullet = /^[-*]\s/.test(line);
    if (line.startsWith("## ")) blocks.push({ kind: "h2", items: [line.slice(3)] });
    else if (line.startsWith("# ")) blocks.push({ kind: "h1", items: [line.slice(2)] });
    else if (ordered || bullet) {
      const kind = ordered ? "ol" : "ul";
      const text = ordered ? line.replace(/^\d+\.\s/, "") : line.slice(2);
      if (list && list.kind === kind) list.items.push(text);
      else {
        list = { kind, items: [text] };
        blocks.push(list);
      }
    } else if (/^\s+\S/.test(line) && list) list.items[list.items.length - 1] += ` ${line.trim()}`;
    else blocks.push({ kind: "p", items: [line] });
  }
  return blocks;
}

/** The body of the limitations document: its title and the intro paragraph (the section header already says that) are left out. */
export function limitationBlocks(source: string): Block[] {
  const all = parseMarkdown(source);
  const first = all.findIndex((b) => b.kind === "ol" || b.kind === "ul" || b.kind === "h2");
  return first < 0 ? all.filter((b) => b.kind !== "h1") : all.slice(first);
}

export default function AboutPage() {
  useDocumentTitle("About");
  const info = useVersionInfo();
  const blocks = limitationBlocks(limitations);
  return (
    <Page>
      <PageHeader eyebrow="07 — About" title="About" description="Versions of the service and the engine, and what AgentBuilder deliberately does not do." />
      <Section num="01" title="Versions">
        {info.isError ? (
          <ErrorState error={info.error} onRetry={() => void info.refetch()} />
        ) : (
          <Panel flush>
            <KeyValue
              items={[
                { key: "AgentBuilder", value: info.data?.version ?? "…", mono: true },
                { key: "Atliq SDK", value: info.data?.sdk_version ?? "…", mono: true },
                { key: "MCP revisions", value: info.data ? info.data.mcp_revisions.join(", ") : "…", mono: true },
                { key: "Language model", value: info.data ? (info.data.llm_mode === "mock" ? "Mock answers (no live endpoint)" : "Live endpoint") : "…" },
              ]}
            />
          </Panel>
        )}
      </Section>
      <Section num="02" title="Known limitations" description="Part of the product as released. They are documented in docs/known-limitations.md and in the API reference.">
        <div className="cx-prose" data-testid="limitations">
          {blocks.map((b, i) => (
            <Fragment key={i}>
              {b.kind === "h2" ? <h3 className="cx-prose__h">{inline(b.items[0] ?? "")}</h3> : null}
              {b.kind === "p" ? <p>{inline(b.items[0] ?? "")}</p> : null}
              {b.kind === "ol" ? (
                <ol>
                  {b.items.map((t, j) => (
                    <li key={j}>{inline(t)}</li>
                  ))}
                </ol>
              ) : null}
              {b.kind === "ul" ? (
                <ul>
                  {b.items.map((t, j) => (
                    <li key={j}>{inline(t)}</li>
                  ))}
                </ul>
              ) : null}
            </Fragment>
          ))}
        </div>
      </Section>
    </Page>
  );
}
