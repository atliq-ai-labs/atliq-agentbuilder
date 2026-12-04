import { Banner, DataTable, EmptyState, Page, PageHeader, Panel, ProgressBar, Section, type DataTableColumn } from "@atliq/ui";
import { useBudgets, useModels } from "@/api/queries";
import type { BudgetWindow, ModelInfo } from "@/api/types";
import { ErrorState, Mono, TableSkeleton, useDocumentTitle } from "@/components/common";
import { compactNumber, cost } from "@/lib/format";

const LIMIT_LABEL: Record<string, string> = { cost: "Cost", total_tokens: "Tokens", input_tokens: "Input tokens", output_tokens: "Output tokens", model_calls: "Model calls", tool_calls: "Tool calls" };

function amount(key: string, value: number): string {
  return key === "cost" ? cost(value) : compactNumber(value);
}

export default function ModelsPage() {
  useDocumentTitle("Models");
  const models = useModels();
  const budgets = useBudgets();

  const modelColumns: DataTableColumn<ModelInfo>[] = [
    { key: "alias", header: "Alias", mono: true, sortable: true, accessor: (m) => m.alias, cell: (m) => <strong>{m.alias}</strong> },
    { key: "provider", header: "Provider", accessor: (m) => m.provider, cell: (m) => <span>{m.provider}{m.provider !== m.configured_provider ? <span className="au-muted"> (configured {m.configured_provider})</span> : null}</span> },
    { key: "model", header: "Model", mono: true, accessor: (m) => m.model ?? "", cell: (m) => <Mono>{m.model ?? "-"}</Mono> },
    { key: "in", header: "Input per 1M", numeric: true, accessor: (m) => m.price?.input_per_million ?? 0, cell: (m) => (m.price ? `${m.price.currency} ${m.price.input_per_million.toFixed(2)}` : "-") },
    { key: "out", header: "Output per 1M", numeric: true, accessor: (m) => m.price?.output_per_million ?? 0, cell: (m) => (m.price ? `${m.price.currency} ${m.price.output_per_million.toFixed(2)}` : "-") },
    { key: "json", header: "JSON schema", accessor: (m) => String(m.supports_json_schema), cell: (m) => (m.supports_json_schema ? "✓ yes" : "– no") },
    { key: "fallback", header: "Fallback", accessor: (m) => (m.fallback ?? []).join(","), cell: (m) => ((m.fallback ?? []).length ? <Mono>{(m.fallback ?? []).join(" → ")}</Mono> : <span className="au-muted">none</span>) },
  ];

  const mock = (models.data ?? []).some((m) => m.provider === "mock");
  return (
    <Page>
      <PageHeader eyebrow="06 — Models" title="Models" description="The model aliases agents can use, with their prices, and the budget windows that limit spending. Read only: aliases come from the service configuration." />
      {mock ? <Banner variant="note" title="A mock model is answering" className="cx-block">Runs use deterministic mock answers until the service is pointed at a live endpoint, so cost stays at zero.</Banner> : null}
      <Section num="01" title="Aliases">
        {models.isError ? (
          <ErrorState error={models.error} onRetry={() => void models.refetch()} />
        ) : models.isPending ? (
          <TableSkeleton rows={3} label="Loading models" />
        ) : (models.data ?? []).length === 0 ? (
          <EmptyState compact title="No model aliases" description="Add aliases to the models file and restart the service." />
        ) : (
          <DataTable aria-label="Model aliases" columns={modelColumns} rows={models.data ?? []} rowKey={(m) => m.alias} rowLabel={(m) => m.alias} />
        )}
      </Section>
      <Section num="02" title="Budget windows" description="Windows declared by agents. Usage counts the current bucket of each window.">
        {budgets.isError ? (
          <ErrorState error={budgets.error} onRetry={() => void budgets.refetch()} />
        ) : budgets.isPending ? (
          <TableSkeleton rows={3} label="Loading budgets" />
        ) : (budgets.data ?? []).length === 0 ? (
          <EmptyState compact title="No budget windows yet" description="Declare windows under spec.budget in an agent, in the Budget tab of the editor. Usage appears after its first run." />
        ) : (
          <div className="cx-budgets">
            {(budgets.data ?? []).map((w: BudgetWindow) => (
              <Panel key={`${w.agent_id}:${w.scope_key}:${w.window}:${w.bucket}`} title={<span><Mono>{w.agent_id ?? "all agents"}</Mono> · {w.window} · {w.scope_key} · {w.bucket}</span>} fig="Window">
                <p className="cx-help">Scope <Mono>{w.scope}</Mono> → <Mono>{w.scope_key}</Mono>, bucket <Mono>{w.bucket}</Mono></p>
                <ul className="cx-limits">
                  {Object.entries(w.limits ?? {}).map(([k, limit]) => {
                    const used = w.used?.[k] ?? 0;
                    return (
                      <li key={k}>
                        <ProgressBar value={Math.min(used, limit)} max={limit} label={`${LIMIT_LABEL[k] ?? k}: ${amount(k, used)} of ${amount(k, limit)}`} showValue />
                      </li>
                    );
                  })}
                  {Object.keys(w.limits ?? {}).length === 0 ? <li className="cx-help">No limits set in this window.</li> : null}
                </ul>
              </Panel>
            ))}
          </div>
        )}
      </Section>
    </Page>
  );
}
