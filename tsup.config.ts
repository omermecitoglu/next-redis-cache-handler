import { defineConfig } from "tsup";

export default defineConfig({
  outDir: "dist",
  entry: [
    "src/index.ts",
    "src/use-cache.ts",
  ],
  format: ["cjs", "esm"],
  dts: true,
  splitting: false,
  clean: true,
  external: [
  ],
  esbuildPlugins: [
  ],
});
