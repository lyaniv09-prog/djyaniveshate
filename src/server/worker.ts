// Inference worker: runs at low OS priority so the main server stays
// responsive (Render health checks) while the 0.1-CPU free instance
// is saturated by ONNX inference. Same model, same settings.
import { setPriority } from "node:os";
import { join } from "node:path";
import { DIM_F, DIM_T } from "./dsp";

try {
  setPriority(0, 19);
} catch {
  /* priority is best-effort */
}

type OrtSession = {
  inputNames: string[];
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: Float32Array }>>;
};
let sessionPromise: Promise<{
  session: OrtSession;
  Tensor: new (t: string, d: Float32Array, dims: number[]) => unknown;
}> | null = null;
function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort = (await import("onnxruntime-node")) as unknown as {
        InferenceSession: { create: (b: Uint8Array, o: Record<string, unknown>) => Promise<OrtSession> };
        Tensor: new (t: string, d: Float32Array, dims: number[]) => unknown;
      };
      const { readFileSync } = await import("node:fs");
      const modelPath = process.env.MODEL_PATH || join(process.cwd(), "model", "kim-vocal-2.fp16.onnx");
      const session = await ort.InferenceSession.create(readFileSync(modelPath), {
        executionProviders: ["cpu"],
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        graphOptimizationLevel: "disabled",
        enableCpuMemArena: true,
        enableMemPattern: false,
      });
      return { session, Tensor: ort.Tensor };
    })();
  }
  return sessionPromise;
}

process.on("message", async (msg: { id: number; spec: Float32Array }) => {
  try {
    const { session, Tensor } = await getSession();
    const tensor = new Tensor("float32", msg.spec, [1, 4, DIM_F, DIM_T]);
    const output = await session.run({ [session.inputNames[0] as string]: tensor });
    const data = (Object.values(output)[0] as { data: Float32Array }).data;
    process.send?.({ id: msg.id, ok: true, data });
  } catch (e) {
    process.send?.({ id: msg.id, ok: false, error: String(e).slice(0, 200) });
  }
});
