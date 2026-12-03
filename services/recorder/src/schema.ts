import { readFileSync } from "node:fs";
import type { Idea } from "@edge-desk/core";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";

// ajv-formats is CommonJS; under NodeNext its default import is typed as the module object.
const addFormats = addFormatsImport as unknown as typeof addFormatsImport.default;

const SCHEMA_URL = new URL("../../../specs/001-world-fair-value/contracts/idea.schema.json", import.meta.url);

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);
const validate = ajv.compile(JSON.parse(readFileSync(SCHEMA_URL, "utf8")));

/** Validates one idea against contracts/idea.schema.json; returns error strings (empty = valid). */
export function ideaSchemaErrors(idea: Idea): string[] {
  if (validate(JSON.parse(JSON.stringify(idea)))) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`);
}

const DATA_MODES = ["live", "fixture"];

/** Validates the `--json` envelope `{ dataMode, generatedAt, notes, ideas }`; returns error strings. */
export function envelopeErrors(env: unknown): string[] {
  if (typeof env !== "object" || env === null) return ["/ not an object"];
  const e = env as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof e.dataMode !== "string" || !DATA_MODES.includes(e.dataMode)) errors.push("/dataMode invalid");
  if (typeof e.generatedAt !== "string" || Number.isNaN(Date.parse(e.generatedAt)))
    errors.push("/generatedAt invalid");
  if (!Array.isArray(e.notes) || !e.notes.every((n) => typeof n === "string")) errors.push("/notes invalid");
  if (!Array.isArray(e.ideas)) errors.push("/ideas invalid");
  else {
    for (const [i, idea] of (e.ideas as Idea[]).entries()) {
      for (const m of ideaSchemaErrors(idea)) errors.push(`/ideas/${i}${m}`);
      if (idea.dataMode !== e.dataMode) errors.push(`/ideas/${i}/dataMode differs from envelope`);
    }
  }
  return errors;
}
