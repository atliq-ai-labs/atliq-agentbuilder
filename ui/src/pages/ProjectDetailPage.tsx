import { basePath } from "@/lib/config";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { Badge, Banner, Button, CodeBlock, ConfirmDialog, DataTable, EmptyState, JsonViewer, Page, PageHeader, Panel, Skeleton, Stat, StatGrid, Tab, TabList, TabPanel, Tabs, useToast, type DataTableColumn } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage, isApiError } from "@/api/errors";
import { qk, useProject, useProjectVersion, useRunsInfinite } from "@/api/queries";
import type { ProjectVersion } from "@/api/types";
import { BuildStatusBadge, CopyButton, ErrorState, Mono, RunStatusBadge, TimeAgo, useDocumentTitle } from "@/components/common";
import { cost, shortId } from "@/lib/format";
import { useUrlParams } from "@/lib/useUrlState";
import { asRecord } from "@/spec/types";

function BuildLog({ log, building }: { log: string; building: boolean }) {
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    // follow the log inside its own box, without scrolling the page
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log.length]);
  if (!log && !building) return <EmptyState compact title="No build log" description="This version has no output recorded." />;
  return (
    // a scrollable log must be reachable by keyboard
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <pre ref={box} className="cx-log" tabIndex={0} aria-label="Build log" data-testid="build-log">
      {log || "Waiting for the build to start…"}
    </pre>
  );
}

export default function ProjectDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const { toast } = useToast();
  const project = useProject(id);
  const [params, setParams] = useUrlParams({ tab: "versions", v: "" });
  const versions = project.data?.versions ?? [];
  const newest = versions.reduce((m, v) => Math.max(m, v.version), 0);
  const selected = Number(params.v) || project.data?.live_version || newest || undefined;
  const building = versions.some((v) => v.version === selected && (v.status === "queued" || v.status === "building"));
  const detail = useProjectVersion(id, selected, building);
  const runs = useRunsInfinite({ agent: project.data?.name ?? "" });
  const [confirmDelete, setConfirmDelete] = useState(false);
  useDocumentTitle(project.data?.name ?? "Project");

  const makeLive = useMutation({
    mutationFn: (v: ProjectVersion) => api.projects.rollback(id as string, v.version),
    onMutate: () => ({ previous: project.data?.live_version ?? null }),
    onSuccess: (_p, v, ctx) => {
      void client.invalidateQueries({ queryKey: qk.project(id as string) });
      void client.invalidateQueries({ queryKey: qk.projects });
      void client.invalidateQueries({ queryKey: qk.agents });
      toast({
        title: `v${v.version} is live`,
        message: `New runs of ${project.data?.name ?? "the project"} use version ${v.version}.`,
        undo: ctx?.previous && ctx.previous !== v.version ? () => makeLiveAgain(ctx.previous as number) : undefined,
      });
    },
    onError: (e) => toast({ kind: "error", title: "Could not make it live", message: errorMessage(e) }),
  });
  const makeLiveAgain = (version: number) => {
    void api.projects.rollback(id as string, version).then(() => {
      void client.invalidateQueries({ queryKey: qk.project(id as string) });
      void client.invalidateQueries({ queryKey: qk.projects });
    });
  };
  const remove = useMutation({
    mutationFn: () => api.projects.remove(id as string),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk.projects });
      void client.invalidateQueries({ queryKey: qk.agents });
      toast({ title: "Project deleted", message: "Its runs stay in the history." });
      navigate("/projects");
    },
    onError: (e) => toast({ kind: "error", title: "Could not delete the project", message: errorMessage(e) }),
  });

  // jump to the build log when a build is running and nothing else was chosen
  const columns: DataTableColumn<ProjectVersion>[] = useMemo(
    () => [
      { key: "version", header: "Version", numeric: true, sortable: true, accessor: (v) => v.version, cell: (v) => <span className="cx-cell-inline"><Mono>v{v.version}</Mono>{v.live ? <span className="cx-livechip">Live</span> : null}</span> },
      { key: "status", header: "Build", accessor: (v) => v.status, cell: (v) => <BuildStatusBadge status={v.status} /> },
      { key: "sha", header: "Archive", mono: true, accessor: (v) => v.archive_sha256, cell: (v) => <span className="au-mono" title={v.archive_sha256}>{v.archive_sha256.slice(0, 10)}</span> },
      { key: "by", header: "By", accessor: (v) => v.created_by ?? "", cell: (v) => <span className="au-muted">{v.created_by ?? "-"}</span> },
      { key: "created", header: "Uploaded", sortable: true, accessor: (v) => Date.parse(v.created_at), cell: (v) => <TimeAgo value={v.created_at} className="au-muted" /> },
    ],
    [],
  );

  if (project.isError) {
    const missing = isApiError(project.error) && project.error.status === 404;
    return (
      <Page>
        {missing ? <EmptyState eyebrow="404 — Project" title="That project does not exist" description={`No project has the id ${id ?? ""}.`} actions={<Link to="/projects"><Button tabIndex={-1}>Back to projects</Button></Link>} /> : <ErrorState error={project.error} onRetry={() => void project.refetch()} title="The project could not be loaded" />}
      </Page>
    );
  }
  if (!project.data) {
    return (
      <Page>
        <PageHeader eyebrow="02 — Projects" title="Project" description="Loading…" />
        <Skeleton variant="block" height={220} />
      </Page>
    );
  }
  const p = project.data;
  const v = detail.data;
  const manifest = asRecord(v?.manifest);
  const runRows = runs.data?.pages.flatMap((x) => x.data) ?? [];
  const deploy = `atliq login --base-url ${window.location.origin}${basePath()} --api-key "$KEY" --service agents\natliq deploy . --name ${p.name} --wait\natliq logs ${p.name} --follow`;

  return (
    <Page>
      <PageHeader
        eyebrow="02 — Projects"
        title={p.name}
        title2={p.live_version ? `live v${p.live_version}` : "not live yet"}
        description={p.description ?? <span className="cx-row"><Mono>{p.id}</Mono><span className="au-muted">A code project. Its agent has the same id.</span></span>}
        actions={<Button variant="danger" onClick={() => setConfirmDelete(true)}>Delete…</Button>}
      />
      <StatGrid cells="sm" boxed className="cx-block" aria-label="Project summary">
        <Stat label="Live version" value={p.live_version ? `v${p.live_version}` : "None"} />
        <Stat label="Newest build" value={<BuildStatusBadge status={p.build_status} size="md" />} note={p.version ? `version ${p.version}` : undefined} />
        <Stat label="Versions" value={versions.length} />
        <Stat label="Agent id" value={p.name} mono />
      </StatGrid>
      {p.build_status === "failed" ? <Banner variant="alert" title="The newest build failed" className="cx-block">The previous live version keeps serving. Open the build log of version {p.version} to see why.</Banner> : null}

      <Tabs value={params.tab} onValueChange={(t) => setParams({ tab: t })}>
        <TabList>
          <Tab value="versions" count={versions.length}>Versions</Tab>
          <Tab value="log">Build log</Tab>
          <Tab value="manifest">Manifest</Tab>
          <Tab value="runs">Runs</Tab>
          <Tab value="deploy">Deploy</Tab>
        </TabList>
        <TabPanel value="versions">
          {versions.length === 0 ? (
            <EmptyState compact title="No versions" description="Upload an archive to create the first version." />
          ) : (
            <DataTable
              aria-label="Versions"
              columns={columns}
              rows={[...versions].sort((a, b) => b.version - a.version)}
              rowKey={(x) => String(x.version)}
              rowLabel={(x) => `version ${x.version}`}
              selectionMode="single"
              selectedKeys={selected ? [String(selected)] : []}
              onSelectionChange={(keys) => keys[0] && setParams({ v: keys[0] })}
              actions={(x) => (
                <span className="cx-row">
                  <Button size="sm" variant="ghost" onClick={() => setParams({ v: String(x.version), tab: "log" })}>Log</Button>
                  <Button size="sm" variant="secondary" disabled={x.live || x.status !== "ready"} loading={makeLive.isPending && makeLive.variables?.version === x.version} onClick={() => makeLive.mutate(x)} title={x.live ? "Already live" : x.status !== "ready" ? "Only a ready build can go live" : `Make v${x.version} live`}>
                    Make live
                  </Button>
                </span>
              )}
            />
          )}
        </TabPanel>
        <TabPanel value="log">
          <Panel fig="Fig. 1." title={<span>Build log {selected ? `· v${selected}` : ""}</span>} actions={v ? <span className="cx-row"><BuildStatusBadge status={v.status} />{v.build_log ? <CopyButton text={v.build_log} label="Copy build log" /> : null}</span> : undefined} flush>
            {detail.isPending ? <Skeleton variant="block" height={160} /> : <BuildLog log={v?.build_log ?? ""} building={building} />}
          </Panel>
          {v?.error ? <Banner variant="alert" title="Build error" className="cx-block">{v.error}</Banner> : null}
        </TabPanel>
        <TabPanel value="manifest">
          {manifest ? <Panel fig="Fig. 2." title={`Manifest · v${selected}`}><JsonViewer value={manifest} defaultExpandedDepth={3} /></Panel> : <EmptyState compact title="No manifest yet" description="The manifest is read when the archive is unpacked." />}
          {v ? <p className="cx-help cx-block">Archive SHA-256 <Mono className="cx-wrap">{v.archive_sha256}</Mono></p> : null}
        </TabPanel>
        <TabPanel value="runs">
          {runRows.length === 0 ? (
            <EmptyState compact title="No runs yet" description="Start a run from the API, or deploy and call the agent." />
          ) : (
            <ul className="cx-decisions">
              {runRows.slice(0, 25).map((r) => (
                <li key={r.id} className="cx-row">
                  <Link to={`/runs/${encodeURIComponent(r.id)}`} className="cx-link cx-mono">{shortId(r.id, 14, 4)}</Link>
                  <RunStatusBadge status={r.status} />
                  <Badge variant="outline">v{r.project_version ?? r.version}</Badge>
                  <TimeAgo value={r.created_at} className="au-muted" />
                  <span className="au-muted cx-count">{cost(r.cost)}</span>
                </li>
              ))}
            </ul>
          )}
        </TabPanel>
        <TabPanel value="deploy">
          <Panel fig="Fig. 3." title="Deploy from a terminal">
            <p className="cx-help">Requires atliq-sdk with the CLI extra. Replace $KEY with an API key of this service.</p>
            <CodeBlock code={deploy} language="bash" title="shell" />
            <p className="cx-help cx-block">Or upload the zip with <strong>Upload project</strong> on the Projects page. Each upload is a new version; a ready one becomes live.</p>
          </Panel>
        </TabPanel>
      </Tabs>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete ${p.name}?`}
        description="The project and its agent are removed from the console. Runs stay in the history."
        confirmLabel="Delete project"
        confirmName={p.name}
        onConfirm={() => {
          setConfirmDelete(false);
          remove.mutate();
        }}
      />
    </Page>
  );
}
