import { build } from "esbuild";
import { mkdirSync } from "node:fs";

mkdirSync("public/assets", { recursive: true });
mkdirSync("dist", { recursive: true });

await build({
  entryPoints: ["src/client/main.tsx"],
  bundle: true,
  minify: true,
  format: "esm",
  platform: "browser",
  target: ["es2020"],
  jsx: "automatic",
  outfile: "public/assets/main.js",
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "info",
});

await build({
  entryPoints: ["src/server/server.ts"],
  bundle: true,
  minify: false,
  format: "cjs",
  platform: "node",
  target: ["node20"],
  outfile: "dist/server.cjs",
  external: ["onnxruntime-node", "mpg123-decoder", "@breezystack/lamejs"],
  logLevel: "info",
});
await build({
  entryPoints: ["src/server/worker.ts"],
  bundle: true,
  minify: false,
  format: "cjs",
  platform: "node",
  target: ["node20"],
  outfile: "dist/worker.cjs",
  external: ["onnxruntime-node"],
  logLevel: "info",
});
console.log("build ok");
