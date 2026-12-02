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
