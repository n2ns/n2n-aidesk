import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

// The repository on GitHub: links of the release's documents to files the release does not hold point there.
export const REPOSITORY = "https://github.com/n2ns/n2n-aidesk/blob/main/";

// The documents of the release: its README.md (service/README.md) and docs/ with the deployment and integration
// documents, each path in the release mapped to its path in the repository.
const FILES: Record<string, string> = {
  "README.md": "service/README.md",
  "docs/deployment.md": "docs/deployment.md",
  "docs/integration.md": "docs/integration.md",
};

// Rewrites the relative links of a document: to a document the release holds, relative to the document's place in the
// release; to any other file of the repository, absolute on GitHub.
function rewrite(root: string, text: string, releasePath: string, repoPath: string): string {
  const inRelease = new Map(Object.entries(FILES).map(([release, repo]) => [repo, release]));
  return text.replace(/^(?:[ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$|\]\(([^)\s]+)\)/gm, (link, fence: string, url: string) => {
    if (fence) return link;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("#")) return link;
    const [path = "", anchor] = url.split("#");
    const target = posix.normalize(posix.join(posix.dirname(repoPath), path));
    const suffix = anchor !== undefined ? `#${anchor}` : "";
    const release = inRelease.get(target);
    if (release === undefined) {
      const directory = statSync(join(root, target), { throwIfNoEntry: false })?.isDirectory();
      const base = directory ? REPOSITORY.replace("/blob/", "/tree/") : REPOSITORY;
      return `](${base}${target}${suffix})`;
    }
    const relative = posix.relative(posix.dirname(releasePath), release);
    return `](./${relative}${suffix})`;
  });
}

// The release's documents read from the repository at root, by their path in the release.
export function releaseDocs(root: string): Map<string, string> {
  return new Map(Object.entries(FILES).map(([release, repo]) => [release, rewrite(root, readFileSync(join(root, repo), "utf8"), release, repo)]));
}
