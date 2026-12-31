// Standalone Render client: same action names/shapes as the Muse Space,
// served by src/server/server.ts at POST /actions.
async function call<T>(action: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch("/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, args }),
  });
  const data = (await res.json().catch(() => ({}))) as { result?: T; error?: string };
  if (!res.ok || data.error) throw new Error(data.error || `http-${res.status}`);
  return data.result as T;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export const api = {
  createJob: (a: any) => call<any>("createJob", a),
  uploadChunk: (a: any) => call<any>("uploadChunk", a),
  prepareJob: (a: any) => call<any>("prepareJob", a),
  prepareMore: (a: any) => call<any>("prepareMore", a),
  prepareFromLink: (a: any) => call<any>("prepareFromLink", a),
  uploadPcmChunk: (a: any) => call<any>("uploadPcmChunk", a),
  detectBpmFromPcm: (a: any) => call<any>("detectBpmFromPcm", a),
  processChunk: (a: any) => call<any>("processChunk", a),
  finalizeStem: (a: any) => call<any>("finalizeStem", a),
  getPeaks: (a: any) => call<any>("getPeaks", a),
  getJob: (a: any) => call<any>("getJob", a),
};
