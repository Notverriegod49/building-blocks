import { readFileSync } from "node:fs";

/** Single source for the version reported over MCP. Resolves from src/ and dist/. */
export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
