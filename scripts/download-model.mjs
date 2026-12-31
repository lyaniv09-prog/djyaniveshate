// Downloads the Kim Vocal 2 fp16 ONNX model at build time (not stored in git)
// and verifies its sha256 before accepting it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const URL =
  "https://huggingface.co/uddompang/kamvox-voice-separator/resolve/c207cd6ae4dd478a65a95a8517d68ed938532795/kim-vocal-2.fp16.onnx";
const SHA256 = "e421ee5c61e77b030c27da6f2afffce4549a4cd5b5b80fd992ed4de60635acc4";
const OUT = "model/kim-vocal-2.fp16.onnx";

mkdirSync("model", { recursive: true });
if (existsSync(OUT)) {
  const hash = createHash("sha256").update(readFileSync(OUT)).digest("hex");
  if (hash === SHA256) {
    console.log("model already present and verified");
    process.exit(0);
  }
  console.log("existing model hash mismatch, re-downloading");
}
console.log("downloading model (~32MB)...");
const res = await fetch(URL, { redirect: "follow" });
if (!res.ok) throw new Error(`model download failed: http ${res.status}`);
const bytes = Buffer.from(await res.arrayBuffer());
const hash = createHash("sha256").update(bytes).digest("hex");
if (hash !== SHA256) throw new Error(`model sha256 mismatch: ${hash}`);
writeFileSync(OUT, bytes);
console.log(`model ok (${(bytes.length / 1048576).toFixed(1)}MB, sha256 verified)`);
