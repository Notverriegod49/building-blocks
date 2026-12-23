import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
async function page(name, title, output) {
  const js = (
    await build({
      entryPoints: [`${name}.js`],
      bundle: true,
      minify: true,
      write: false,
    })
  ).outputFiles[0].text;
  writeFileSync(
    output,
    `<!doctype html><html lang="en"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${readFileSync(name === "viewer" ? "style.css" : `${name}.css`)}</style><body><script>${js.replaceAll("</script", "<\\/script")}</script></body></html>`,
  );
}
await page("viewer", "Building Blocks · Swarm viewer", "index.html");
await page("panel", "Swarm", "panel.html");
