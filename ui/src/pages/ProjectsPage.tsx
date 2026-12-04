import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { Banner, Button, DataTable, Dialog, EmptyState, FileDropzone, FormField, Input, Page, PageHeader, SearchField, formatBytes, useToast, type DataTableColumn } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage, isApiError } from "@/api/errors";
import { qk, useProjects } from "@/api/queries";
import type { Project } from "@/api/types";
import { BuildStatusBadge, ErrorState, Mono, TableSkeleton, TimeAgo, useDocumentTitle } from "@/components/common";
import { slugify } from "@/spec/templates";
import { useUrlParams } from "@/lib/useUrlState";

const MAX_BYTES = 50 * 1024 * 1024;

export function UploadDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const { toast } = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [rejected, setRejected] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The dropzone's own file input is hidden from assistive technology, so it must not take the initial focus.
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setFile(null);
      setName("");
      setRejected(null);
      setProblem(null);
    }
  }, [open]);

  const upload = useMutation({
    mutationFn: () => api.projects.upload(file as File, name.trim() || undefined),
    onSuccess: (created) => {
      void client.invalidateQueries({ queryKey: qk.projects });
      toast({ title: "Upload accepted", message: `${created.name} version ${created.version} is building. The log follows on the next page.` });
      onClose();
      navigate(`/projects/${encodeURIComponent(created.id)}?v=${created.version ?? ""}&tab=log`);
    },
    onError: (e) => setProblem(isApiError(e) && e.details.length ? `${e.message} ${e.details.map((d) => `${d.path}: ${d.message}`).join("; ")}` : errorMessage(e)),
  });
  const suggested = file ? slugify(file.name.replace(/\.zip$/i, "")) : "";
  return (
    <Dialog
      open={open}
      onClose={onClose}
      eyebrow="Projects"
      title="Upload a project"
      description="A zip with atliq.toml, requirements.lock and src/. It is built from its lock file, and a ready version becomes live."
      size="md"
      initialFocusRef={nameRef}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={() => upload.mutate()} loading={upload.isPending} disabled={!file}>Upload and build</Button>
        </>
      }
    >
      <div className="cx-form">
        {problem ? <Banner variant="alert" title="Not accepted" onDismiss={() => setProblem(null)}>{problem}</Banner> : null}
        <FileDropzone
          accept={[".zip"]}
          maxSize={MAX_BYTES}
          maxFiles={1}
          title="Drop the project archive here"
          hint={`A .zip up to ${formatBytes(MAX_BYTES)}.`}
          buttonLabel="Choose a zip"
          onFilesAccepted={(files) => {
            setFile(files[0] ?? null);
            setRejected(null);
            setProblem(null);
          }}
          onFilesRejected={(r) => setRejected(r.map((x) => `${x.file.name}: ${x.reason}`).join(" "))}
          onRemove={() => setFile(null)}
        />
        {rejected ? <p className="cx-help" role="alert">! {rejected}</p> : null}
        <FormField label="Name" help={`Optional. Defaults to the manifest name${suggested ? ` (not ${suggested})` : ""}. It is also the agent id.`}>
          <Input ref={nameRef} mono value={name} onChange={(e) => setName(e.target.value)} placeholder="refund-helper" autoComplete="off" />
        </FormField>
      </div>
    </Dialog>
  );
}

export default function ProjectsPage() {
  useDocumentTitle("Projects");
  const projects = useProjects();
  const navigate = useNavigate();
  const [params, setParams] = useUrlParams({ q: "", upload: "" });
  const q = params.q.trim().toLowerCase();
  const rows = (projects.data ?? []).filter((p) => !q || p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q));

  const columns: DataTableColumn<Project>[] = [
    { key: "name", header: "Project", sortable: true, accessor: (p) => p.name, cell: (p) => <span className="cx-cell-stack"><Link to={`/projects/${encodeURIComponent(p.id)}`} className="cx-cell-title" onClick={(e) => e.stopPropagation()}>{p.name}</Link><Mono className="cx-cell-sub">{p.id}</Mono></span> },
    { key: "live", header: "Live version", numeric: true, sortable: true, accessor: (p) => p.live_version ?? 0, cell: (p) => (p.live_version ? <Mono>v{p.live_version}</Mono> : <span className="au-muted">none yet</span>) },
    { key: "build", header: "Newest build", sortable: true, accessor: (p) => p.build_status ?? "", cell: (p) => <span className="cx-cell-inline"><BuildStatusBadge status={p.build_status} />{p.version ? <Mono className="au-muted">v{p.version}</Mono> : null}</span> },
    { key: "updated", header: "Updated", sortable: true, accessor: (p) => Date.parse(p.updated_at), cell: (p) => <TimeAgo value={p.updated_at} className="au-muted" /> },
  ];

  return (
    <Page>
      <PageHeader eyebrow="02 — Projects" title="Projects" description="Code projects built with the SDK. Upload a zip, watch it build, and make a version live." actions={<Button arrow onClick={() => setParams({ upload: "1" })}>Upload project</Button>} />
      {projects.isError ? (
        <ErrorState error={projects.error} onRetry={() => void projects.refetch()} title="Projects could not be loaded" />
      ) : projects.isPending ? (
        <TableSkeleton label="Loading projects" />
      ) : (projects.data ?? []).length === 0 ? (
        <EmptyState
          eyebrow="Fig. 1. Empty"
          title="No projects yet"
          description="Upload a project archive, or run atliq deploy from a project directory. A ready version creates an agent of the same name."
          actions={<Button onClick={() => setParams({ upload: "1" })}>Upload project</Button>}
        />
      ) : (
        <section aria-label="Projects">
          <div className="cx-filterbar">
            <SearchField label="Filter projects" placeholder="Filter by name" hotkey value={params.q} onValueChange={(v) => setParams({ q: v })} onClear={() => setParams({ q: "" })} className="cx-filterbar__search" />
            <span className="cx-filterbar__count au-muted" aria-live="polite">{rows.length} of {projects.data?.length}</span>
          </div>
          {rows.length === 0 ? (
            <EmptyState compact title="No projects match" description={`Nothing matches "${params.q}".`} actions={<Button variant="secondary" onClick={() => setParams({ q: "" })}>Clear filter</Button>} />
          ) : (
            <DataTable aria-label="Projects" columns={columns} rows={rows} rowKey={(p) => p.id} rowLabel={(p) => p.name} onRowClick={(p) => navigate(`/projects/${encodeURIComponent(p.id)}`)} defaultSort={{ key: "updated", direction: "descending" }} />
          )}
        </section>
      )}
      <UploadDialog open={params.upload === "1"} onClose={() => setParams({ upload: "" })} />
    </Page>
  );
}
