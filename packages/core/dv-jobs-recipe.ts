import { createHash } from "node:crypto";
import type { DvInspection, DvVerification } from "./dv-jobs-adapters";

export const DV_OPERATION = "profile7-rpu-convert-discard-el";
export const DV_RECIPE_VERSION = 1;

export type DvRecipe = {
  version: typeof DV_RECIPE_VERSION;
  operation: typeof DV_OPERATION;
  sourceHash: string;
  profile: string;
  layer: string;
  losses: string[];
  tools: Record<string, string>;
  destination: string;
};

const HASH = /^[a-f0-9]{64}$/;

export function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean && clean.length <= max ? clean : null;
}

function toolVersions(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const keys = Object.keys(source).sort();
  if (!keys.length || keys.length > 40) return null;
  const tools: Record<string, string> = {};
  for (const key of keys) {
    const name = text(key, 80);
    const version = text(source[key], 200);
    if (!name || !version) return null;
    tools[name] = version;
  }
  return tools;
}

function lossList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 50) return null;
  const losses: string[] = [];
  for (const entry of value) {
    const clean = text(entry, 500);
    if (!clean) return null;
    if (!losses.includes(clean)) losses.push(clean);
  }
  return losses.sort();
}

export function validateInspection(value: unknown, expectedHash?: string): DvInspection {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("DV_INSPECTION_INVALID");
  const raw = value as Record<string, unknown>;
  const profile = text(raw.profile, 40);
  const layer = text(raw.layer, 40);
  const losses = lossList(raw.losses);
  const tools = toolVersions(raw.tools);
  if (
    !profile ||
    !layer ||
    typeof raw.eligible !== "boolean" ||
    typeof raw.sourceHash !== "string" ||
    !HASH.test(raw.sourceHash) ||
    !losses ||
    !tools
  )
    throw Error("DV_INSPECTION_INVALID");
  if (expectedHash !== undefined && raw.sourceHash !== expectedHash) throw Error("DV_SOURCE_HASH");
  return {
    profile,
    layer: layer.toUpperCase(),
    sourceHash: raw.sourceHash,
    eligible: raw.eligible,
    losses,
    tools,
  };
}

export function convertible(inspection: DvInspection) {
  return (
    inspection.eligible === true &&
    inspection.profile === "7" &&
    (inspection.layer === "MEL" || inspection.layer === "FEL") &&
    inspection.losses.length > 0 &&
    Object.keys(inspection.tools).length > 0
  );
}

export function buildRecipe(inspection: DvInspection, destination: string): DvRecipe {
  if (!convertible(inspection)) throw Error("DV_NOT_ELIGIBLE");
  return {
    version: DV_RECIPE_VERSION,
    operation: DV_OPERATION,
    sourceHash: inspection.sourceHash,
    profile: inspection.profile,
    layer: inspection.layer,
    losses: [...inspection.losses].sort(),
    tools: { ...inspection.tools },
    destination,
  };
}

export function validateRecipe(value: unknown): DvRecipe {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("DV_RECIPE_MISMATCH");
  const raw = value as Record<string, unknown>;
  const profile = text(raw.profile, 40);
  const layer = text(raw.layer, 40);
  const losses = lossList(raw.losses);
  const tools = toolVersions(raw.tools);
  const destination = text(raw.destination, 260);
  if (
    raw.version !== DV_RECIPE_VERSION ||
    raw.operation !== DV_OPERATION ||
    typeof raw.sourceHash !== "string" ||
    !HASH.test(raw.sourceHash) ||
    !profile ||
    !layer ||
    !losses ||
    !tools ||
    !destination
  )
    throw Error("DV_RECIPE_MISMATCH");
  return {
    version: DV_RECIPE_VERSION,
    operation: DV_OPERATION,
    sourceHash: raw.sourceHash,
    profile,
    layer,
    losses,
    tools,
    destination,
  };
}

export function recipeHash(recipe: DvRecipe) {
  return sha256(canonicalJson(recipe));
}

export function dedupKey(recipe: DvRecipe) {
  return sha256(canonicalJson({ sourceHash: recipe.sourceHash, recipeHash: recipeHash(recipe) }));
}

export function validateVerification(value: unknown): DvVerification {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("DV_INSPECTION_INVALID");
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.verified !== "boolean" ||
    !Array.isArray(raw.issues) ||
    raw.issues.length > 100 ||
    typeof raw.sourceHash !== "string" ||
    !HASH.test(raw.sourceHash) ||
    typeof raw.outputHash !== "string" ||
    !HASH.test(raw.outputHash)
  )
    throw Error("DV_INSPECTION_INVALID");
  const issues: string[] = [];
  for (const item of raw.issues) {
    const clean = text(item, 500);
    if (!clean) throw Error("DV_INSPECTION_INVALID");
    issues.push(clean);
  }
  return {
    verified: raw.verified,
    issues,
    sourceHash: raw.sourceHash,
    outputHash: raw.outputHash,
  };
}
