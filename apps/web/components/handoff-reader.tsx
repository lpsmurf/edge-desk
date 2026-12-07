"use client";
import { type HandoffParse, hasHandoffParams, parseHandoffParams } from "@edge-desk/ticket";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";

export type HandoffState = HandoffParse;

/**
 * Reads a "Your agent prepares, you approve" link once, hands the validated request to the page and
 * strips the params so a reload does not re-open the drawer. Renders nothing; never quotes or signs.
 */
export function HandoffReader({ onHandoff }: { onHandoff: (h: HandoffState) => void }) {
  const params = useSearchParams();
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !hasHandoffParams(params)) return;
    done.current = true;
    onHandoff(parseHandoffParams(params));
    window.history.replaceState(null, "", window.location.pathname);
  }, [params, onHandoff]);
  return null;
}
