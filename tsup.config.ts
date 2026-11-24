import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    opendex: "src/apps/opendex.ts",
    "opendex-mcp": "src/apps/opendex-mcp.ts",
    opendexd: "src/apps/opendexd.ts"
  },
  format: ["esm"],
  target: "node22",
  platform: "node",
  bundle: true,
  splitting: true,
  sourcemap: true,
  clean: true,
  dts: false,
  outExtension: () => ({ js: ".mjs" }),
  external: ["@modelcontextprotocol/server", "@modelcontextprotocol/core", "ws"]
});
