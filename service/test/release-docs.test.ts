import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { releaseDocs, REPOSITORY } from "../scripts/release-docs.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

// GitHub's anchor of a heading
const slug = (heading: string) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
const anchors = (text: string) => new Set(text.split("\n").filter((l) => /^#+ /.test(l)).map((l) => slug(l.replace(/^#+ /, ""))));

test("every link of the release's documents opens: in the release, or on GitHub to a file of the repository", () => {
  const docs = releaseDocs(root);
  assert.deepEqual([...docs.keys()], ["README.md", "docs/deployment.md", "docs/integration.md"]);
  let links = 0;
  for (const [path, text] of docs) {
    const prose = text.replace(/```[\s\S]*?```/g, "");
    for (const [, url] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      links++;
      const [target = "", anchor] = url.split("#");
      if (url.startsWith(REPOSITORY)) {
        assert.ok(existsSync(`${root}/${target.slice(REPOSITORY.length)}`), `${path}: ${url}`);
        if (anchor && target.endsWith(".md")) assert.ok(anchors(readFileSync(`${root}/${target.slice(REPOSITORY.length)}`, "utf8")).has(anchor), `${path}: ${url}`);
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(url)) continue;
      const file = target ? posix.normalize(posix.join(posix.dirname(path), target)) : path;
      assert.ok(docs.has(file), `${path}: ${url} is not in the release`);
      if (anchor) assert.ok(anchors(docs.get(file)!).has(anchor), `${path}: ${url} has no such heading`);
    }
  }
  assert.ok(links > 10);
});

test("release documents use GitHub tree links for directories and leave code fences alone", () => {
  const fixture = mkdtempSync(join(tmpdir(), "aidesk-docs-"));
  try {
    for (const dir of ["service", "docs"]) mkdirSync(join(fixture, dir));
    const code = "```md\n[example](../example)\n```";
    writeFileSync(join(fixture, "service/README.md"), code);
    writeFileSync(join(fixture, "docs/deployment.md"), "[service](../service)");
    writeFileSync(join(fixture, "docs/integration.md"), "");
    const docs = releaseDocs(fixture);
    assert.equal(docs.get("README.md"), code);
    assert.match(docs.get("docs/deployment.md")!, /\/tree\/main\/service\)/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
