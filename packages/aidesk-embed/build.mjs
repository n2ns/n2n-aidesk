import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const widgetStylesPath = require.resolve("@n2ns/aidesk-widget/styles.css");
// Shadow DOM rem units still resolve against the host document's <html> font-size;
// convert rem lengths to 16px-based px for the standalone embed bundle without changing React widget CSS.
const widgetStyles = readFileSync(widgetStylesPath, "utf8").replace(
  /(^|[^\w-])(\d*\.?\d+)rem\b/gi,
  (_, prefix, value) => `${prefix}${Number((Number(value) * 16).toFixed(4))}px`,
);

mkdirSync(join(here, "dist"), { recursive: true });

const shared = {
  bundle: true,
  platform: "browser",
  target: ["es2022"],
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
    __CHAT_WIDGET_STYLES__: JSON.stringify(widgetStyles),
  },
};

await Promise.all([
  esbuild.build({
    ...shared,
    entryPoints: [join(here, "src/index.ts")],
    format: "iife",
    outfile: join(here, "dist/aidesk-embed.js"),
  }),
  esbuild.build({
    ...shared,
    entryPoints: [join(here, "src/esm.ts")],
    format: "esm",
    outfile: join(here, "dist/esm.js"),
  }),
]);
