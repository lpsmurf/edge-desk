import type { parseCliArgs } from "./cli-args.js";
import type { YtdExtremeInput } from "./handlers.js";

/** --ytd-low / --ytd-high with --ytd-source (and optional --ytd-observed-at); undefined when not given. */
export function ytdFromFlags(values: ReturnType<typeof parseCliArgs>["values"]): YtdExtremeInput | undefined {
  const low = values["ytd-low"];
  const high = values["ytd-high"];
  if (low === undefined && high === undefined) return undefined;
  if (low !== undefined && high !== undefined) throw new Error("pass --ytd-low or --ytd-high, not both");
  const source = values["ytd-source"];
  if (!source) throw new Error("--ytd-low/--ytd-high need --ytd-source (where the value came from)");
  const observedAt = values["ytd-observed-at"];
  if (!observedAt) {
    throw new Error(
      "--ytd-low/--ytd-high need --ytd-observed-at (ISO 8601 with Z or offset); it is never defaulted to now",
    );
  }
  const raw = ((low ?? high) as string).trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error("--ytd-low/--ytd-high must be a plain decimal USD price");
  return {
    kind: low !== undefined ? "low" : "high",
    valueUsd: Number(raw),
    source,
    observedAt,
  };
}

/** ytdExtreme from the JSON file: null/undefined = absent; anything but an object is an error. */
export function ytdFromJson(v: unknown): YtdExtremeInput | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new Error("ytdExtreme in the JSON must be an object");
  return v as YtdExtremeInput;
}
