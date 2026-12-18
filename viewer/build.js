import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
const js = (
  await build({
    entryPoints: ["viewer.js"],
    bundle: true,
    minify: true,
    write: false,
  })
).outputFiles[0].text;
writeFileSync(
  "index.html",
  `<!doctype html><html lang="en"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Building Blocks · Swarm viewer</title><style>${readFileSync("style.css")}</style><body><script>${js.replaceAll("</script", "<\\/script")}</script></body></html>`,
);
