import cds from "@sap/cds";
import { z } from "zod";

/**
 * Schemas for the JSON kept in LargeString columns (Invoices.fieldConfidence,
 * sourceSnippets, correctedFields). These feed the Validator's confidence
 * locks, so a malformed value must not flow through as the wrong shape.
 *
 * Entries are validated one by one: a single bad entry is dropped (and
 * logged) instead of discarding the whole map, so one corrupt value can't
 * unlock every field of an invoice.
 */

const LOG = cds.log("stored-json");

/** { field: confidence 0..1 } */
export const StoredConfidence = z.record(z.string(), z.unknown()).transform((o) => {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) out[k] = v;
    else LOG.warn(`fieldConfidence.${k}: dropped invalid value`, v);
  }
  return out;
});

/** { field: source snippet } */
export const StoredSnippets = z.record(z.string(), z.unknown()).transform((o) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === "string") out[k] = v;
    else LOG.warn(`sourceSnippets.${k}: dropped non-string value`, v);
  }
  return out;
});

/** [field, ...] */
export const StoredFieldList = z.array(z.unknown()).transform((a) => a.filter((v): v is string => typeof v === "string" && v.length > 0));

/**
 * Parses a stored JSON column against `schema`. Empty -> `fallback`; invalid
 * JSON or the wrong overall shape (e.g. an array where a map is expected) ->
 * `fallback`, with a warning naming the column.
 */
export function parseStored<S extends z.ZodType>(column: string, schema: S, raw: unknown, fallback: z.output<S>): z.output<S> {
  if (raw === null || raw === undefined || raw === "") return fallback;
  let json: unknown;
  try {
    json = JSON.parse(String(raw));
  } catch {
    LOG.warn(`${column}: not valid JSON, using default`);
    return fallback;
  }
  const res = schema.safeParse(json);
  if (!res.success) {
    LOG.warn(`${column}: unexpected shape, using default -`, z.prettifyError(res.error));
    return fallback;
  }
  return res.data;
}
