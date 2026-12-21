// Typed contracts and dynamic loading for the parallel Dolby Vision adapters.
// The adapter files are loaded only at execution time so this module compiles
// and tests run without requiring missing parallel files.
export type DvInspection = {
  profile: string;
  layer: string;
  sourceHash: string;
  eligible: boolean;
  losses: string[];
  tools: Record<string, string>;
};
export type DvConversion = {
  output: string;
  outputHash: string;
  inspection: DvInspection;
};
export type DvVerification = {
  verified: boolean;
  issues: string[];
  sourceHash: string;
  outputHash: string;
};
export type DvEngine = {
  inspectDv(source: string, workDir: string): Promise<DvInspection>;
  convertDv(source: string, workDir: string, expectedHash: string): Promise<DvConversion>;
};
export type DvVerify = {
  verifyDv(source: string, candidate: string, workDir: string): Promise<DvVerification>;
};

async function loadAdapter(specifier: string, fallback: string): Promise<Record<string, unknown>> {
  let loaded: unknown;
  try {
    loaded = await import(specifier);
  } catch {
    throw Error(fallback);
  }
  if (!loaded || typeof loaded !== "object") throw Error("DV_ADAPTER_INVALID");
  return loaded as Record<string, unknown>;
}

export async function loadDvEngine(): Promise<DvEngine> {
  const specifier: string = "./dv-engine.js";
  const loaded = await loadAdapter(specifier, "DV_ENGINE_MISSING");
  if (typeof loaded.inspectDv !== "function" || typeof loaded.convertDv !== "function")
    throw Error("DV_ADAPTER_INVALID");
  return loaded as unknown as DvEngine;
}

export async function loadDvVerify(): Promise<DvVerify> {
  const specifier: string = "./dv-verify.js";
  const loaded = await loadAdapter(specifier, "DV_VERIFY_MISSING");
  if (typeof loaded.verifyDv !== "function") throw Error("DV_ADAPTER_INVALID");
  return loaded as unknown as DvVerify;
}
