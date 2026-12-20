// Builds the ready-to-run release of the service: release/n2n-aidesk-service-<version>/ holds package.json, node_modules
// with the production dependencies (the workspace packages included as packed tarballs), service/dist, and README.md and docs/
// (see release-docs.ts), and
// release/n2n-aidesk-service-<version>.tar.gz is that directory packed. Run it from the repository (npm run package -w
// service); it builds every workspace first and needs the npm registry for the third-party dependencies. On the
// server, unpack and start: node service/dist/main.js --config <file>.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseDocs } from "./release-docs.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const service = JSON.parse(readFileSync(join(root, "service/package.json"), "utf8"));
const name = `n2n-aidesk-service-${service.version}`;
const releaseDir = join(root, "release");
const out = join(releaseDir, name);
const packs = join(out, ".packs");

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

rmSync(out, { recursive: true, force: true });
rmSync(join(releaseDir, `${name}.tar.gz`), { force: true });
mkdirSync(packs, { recursive: true });

run("npm", ["run", "build"], root);

// the workspace packages the service uses, as the tarballs npm would publish
// Keep the locked production graph, replacing workspace links with the exact archives shipped below.
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
const packages = Object.fromEntries(Object.entries(lock.packages).filter(([key, pkg]) =>
  key.startsWith("node_modules/") && !pkg.dev && !pkg.link
));
const local = {};
for (const dep of Object.keys(service.dependencies).filter((d) => d.startsWith("@n2ns/"))) {
  const dir = `packages/${dep.slice("@n2ns/".length)}`;
  const [packed] = JSON.parse(run("npm", ["pack", "-w", dir, "--pack-destination", packs, "--json"], root));
  local[dep] = `file:.packs/${packed.filename}`;
  const { version, dependencies, engines, peerDependencies } = lock.packages[dir];
  packages[`node_modules/${dep}`] = {
    version, dependencies, engines, peerDependencies, resolved: local[dep], integrity: packed.integrity,
  };
}

const manifest = {
  name: "n2n-aidesk-service",
  version: service.version,
  private: true,
  license: service.license,
  type: "module",
  engines: service.engines,
  dependencies: { ...service.dependencies, ...local },
  // the workspace packages depend on each other by version: use the packed ones everywhere
  overrides: local,
};
const writeJson = (file, value) => writeFileSync(join(out, file), JSON.stringify(value, null, 2) + "\n");
writeJson("package.json", manifest);
writeJson("package-lock.json", {
  name: manifest.name, version: manifest.version, lockfileVersion: lock.lockfileVersion, requires: true,
  packages: { "": manifest, ...packages },
});
run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], out);

cpSync(join(root, "service/dist"), join(out, "service/dist"), { recursive: true });
// README.md and docs/: the deployment and integration documents, their links to the rest of the repository on GitHub
for (const [path, text] of releaseDocs(root)) {
  mkdirSync(dirname(join(out, path)), { recursive: true });
  writeFileSync(join(out, path), text);
}
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));

run("tar", ["-czf", `${name}.tar.gz`, name], releaseDir);
console.log(`Built ${join(releaseDir, `${name}.tar.gz`)}`);
