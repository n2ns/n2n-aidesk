import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const widgetStylesPath = require.resolve("@n2ns/chat-widget/styles.css");
const widgetStyles = readFileSync(widgetStylesPath, "utf8");

mkdirSync(join(here, "dist"), { recursive: true });

await esbuild.build({
  entryPoints: [join(here, "src/index.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  outfile: join(here, "dist/chat-embed.js"),
  define: {
    "process.env.NODE_ENV": '"production"',
    __CHAT_WIDGET_STYLES__: JSON.stringify(widgetStyles),
  },
});
