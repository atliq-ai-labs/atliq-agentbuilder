import { asRecord, stepsOf } from "./types";

export interface ExportFile {
  path: string;
  /** Preview text. The generated file in the downloaded project can differ in detail. */
  content: string;
  /** One line about what the file is for. */
  note: string;
}

export interface ExportOptions {
  /** Names of registry tools that use `forward_principal` (they add a tests/conftest.py). */
  forwardingTools?: string[];
  /** Secret names referenced by tool configurations. */
  secrets?: string[];
  includeSamples?: boolean;
  /** Sample inputs from recent runs (only used when includeSamples is true). */
  samples?: unknown[];
  /** Hosts the project calls (egress list of the manifest). */
  hosts?: string[];
  yamlText?: string;
}

export function packageName(slug: string): string {
  const pkg = slug.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  return /^[a-z_]/.test(pkg) ? pkg : `agent_${pkg}`;
}

export function secretEnvName(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

/** The files `POST /v1/agents/{id}/export` puts in the project zip, with preview contents. */
export function exportFiles(doc: unknown, options: ExportOptions = {}): ExportFile[] {
  const root = asRecord(doc) ?? {};
  const meta = asRecord(root.metadata) ?? {};
  const slug = typeof meta.id === "string" && meta.id ? meta.id : "agent";
  const name = typeof meta.name === "string" ? meta.name : slug;
  const description = typeof meta.description === "string" && meta.description ? meta.description : name;
  const pkg = packageName(slug);
  const steps = stepsOf(doc);
  const secretEnv = [...new Set((options.secrets ?? []).map(secretEnvName))];
  const forwards = (options.forwardingTools ?? []).length > 0;
  const env = [...new Set(["ATLIQ_MODEL_API_KEY", "ATLIQ_MODEL_BASE_URL", ...secretEnv, ...(forwards ? ["PRINCIPAL_SIGNING_KEY"] : [])])].sort();
  const hosts = [...new Set(options.hosts ?? [])].sort();
  const arr = (items: string[]) => `[${items.map((i) => JSON.stringify(i)).join(", ")}]`;
  const sample = options.includeSamples && options.samples?.length ? options.samples.slice(0, 20) : [];
  const files: ExportFile[] = [];
  const add = (path: string, note: string, content: string) => files.push({ path, note, content });

  add(
    "atliq.toml",
    "The project manifest the platform and `atliq deploy` read.",
    `[project]\nkind = "agent"\nname = "${slug}"\nentrypoint = "${pkg}.agent:agent"\ndescription = ${JSON.stringify(description)}\n\n[sdk]\nversion = "1.0"\n\n[runtime]\npython = ">=3.10"\nmemory_mb = 256\ntimeout_s = 600\negress = ${arr(hosts)}\nenv = ${arr(env)}\n`,
  );
  add("pyproject.toml", "Package metadata and the pinned SDK dependency.", `[project]\nname = "${slug}"\nversion = "0.1.0"\ndescription = ${JSON.stringify(description)}\ndependencies = ["atliq-sdk==1.0.0"]\n`);
  add("requirements.lock", "Locked dependencies for reproducible builds.", "atliq-sdk==1.0.0\n");
  add(`src/${pkg}/__init__.py`, "Package marker.", `"""${name}: an Atliq agent project."""\n`);
  add(`src/${pkg}/agent.py`, "Builds the agent from spec/agent.yaml and the modules below.", "# Loads spec/agent.yaml and wires tools, guardrails, policies and budgets.\n");
  add(`src/${pkg}/tools.py`, "The registry tools this agent uses, as SDK tools.", `# ${steps.filter((s) => s.type === "tool").length} tool step(s) call the tools defined here.\n`);
  add(`src/${pkg}/guardrails.py`, "Guardrails from the spec.", "# Rendered from spec.guardrails.\n");
  add(`src/${pkg}/policies.py`, "Approval policies from the spec.", "# Rendered from spec.approvals and approval steps.\n");
  add(`src/${pkg}/budgets.py`, "Budget limits and windows from the spec.", "# Rendered from spec.budget.\n");
  add(`src/${pkg}/settings.py`, "Environment-driven settings (model endpoint, secrets). No values are exported.", `# Reads: ${env.join(", ")}\n`);
  add("spec/agent.yaml", "The agent document, as saved.", options.yamlText ?? "");
  add("tests/__init__.py", "Package marker.", "");
  if (forwards) add("tests/conftest.py", "Signing key for the principal forwarding tests.", "# Sets a test-only PRINCIPAL_SIGNING_KEY.\n");
  add("tests/test_agent.py", "One mock-model test per workflow path.", "# One test per path through the workflow, run with a mock model.\n");
  add("tests/evals/__init__.py", "Package marker.", "");
  add(
    "tests/evals/dataset.jsonl",
    sample.length ? `Seeded with the inputs of ${sample.length} recent run${sample.length === 1 ? "" : "s"} (no outputs).` : "A sample input generated from the input schema.",
    (sample.length ? sample : [{}]).map((s) => JSON.stringify({ input: s })).join("\n") + "\n",
  );
  add("tests/evals/test_evals.py", "Runs the dataset through the agent.", "# Evaluates the dataset with the SDK's evaluation helpers.\n");
  add("Dockerfile", "Container image for the runner.", 'FROM python:3.12-slim\nCMD ["python", "-m", "atliq.runner", "--manifest", "atliq.toml"]\n');
  add("compose.yml", "Run the project locally with Docker Compose.", `services:\n  agent:\n    build: .\n    env_file: .env\n`);
  add(".env.example", "Environment variable names (never values).", env.map((n) => `${n}=`).join("\n") + "\n");
  add("Makefile", "install, lock, test, validate, run, eval, docker.", ".PHONY: install lock test validate run eval docker\n");
  add("README.md", "How to run, test and deploy the exported project.", `# ${name}\n\n${description}\n\nRun \`make run\`, test with \`make test\`, deploy with \`atliq deploy\`.\n`);
  add(".github/workflows/ci.yml", "Continuous integration: install, lint and test.", "name: ci\non: [push]\n");
  add(".gitignore", "Ignored files.", ".venv/\n__pycache__/\n.env\n");
  return files;
}

export interface TreeNode {
  id: string;
  label: string;
  children?: TreeNode[];
}

/** Nests file paths into folders for the `FileTree`. */
export function treeOfPaths(paths: string[]): TreeNode[] {
  const root: TreeNode = { id: "", label: "", children: [] };
  for (const path of [...paths].sort((a, b) => a.localeCompare(b))) {
    const parts = path.split("/");
    let node = root;
    parts.forEach((part, i) => {
      const id = parts.slice(0, i + 1).join("/");
      node.children = node.children ?? [];
      let child = node.children.find((c) => c.id === id);
      if (!child) {
        child = i === parts.length - 1 ? { id, label: part } : { id, label: part, children: [] };
        node.children.push(child);
      }
      node = child;
    });
  }
  const order = (nodes: TreeNode[]): TreeNode[] =>
    [...nodes]
      .sort((a, b) => Number(!!b.children) - Number(!!a.children) || a.label.localeCompare(b.label))
      .map((n) => (n.children ? { ...n, children: order(n.children) } : n));
  return order(root.children ?? []);
}
