// Refreshes vendor/atliq-ui.tgz from the design system package and updates the lock file.
//
//   node scripts/refresh-kit.mjs [path-to-atliq-ui-repo]     (default: ../../atliq-ui, next to this repository)
//
// It copies atliq-ui/dist/atliq-ui-<version>.tgz when present; otherwise it runs `npm pack` inside src/react.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const uiDir = resolve(here, "..");
const vendorDir = resolve(uiDir, "..", "vendor");
const kitRepo = resolve(process.argv[2] ?? join(uiDir, "..", "..", "atliq-ui"));
const target = join(vendorDir, "atliq-ui.tgz");

if (!existsSync(join(kitRepo, "src", "react", "package.json"))) {
  console.error(`The design system repository was not found at ${kitRepo}`);
  process.exit(1);
}
const version = JSON.parse(readFileSync(join(kitRepo, "src", "react", "package.json"), "utf8")).version;
mkdirSync(vendorDir, { recursive: true });

let source = join(kitRepo, "dist", `atliq-ui-${version}.tgz`);
if (!existsSync(source)) {
  const out = join(kitRepo, "dist");
  mkdirSync(out, { recursive: true });
  const pack = spawnSync("npm", ["pack", "--pack-destination", out, "--silent"], { cwd: join(kitRepo, "src", "react"), shell: true, encoding: "utf8" });
  if (pack.status !== 0) {
    console.error(pack.stderr || pack.stdout);
    process.exit(pack.status ?? 1);
  }
  const packed = readdirSync(out).find((f) => f.startsWith("atliq-ui-") && f.endsWith(".tgz") && !f.includes("-css-"));
  if (!packed) {
    console.error("npm pack produced no tarball");
    process.exit(1);
  }
  source = join(out, packed);
}
copyFileSync(source, target);
console.log(`vendor/atliq-ui.tgz <- ${source}`);

// Re-resolving the file: dependency refreshes its integrity hash in package-lock.json and node_modules.
const install = spawnSync("npm", ["install", "file:../vendor/atliq-ui.tgz", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: uiDir, shell: true, stdio: "inherit" });
process.exit(install.status ?? 0);
