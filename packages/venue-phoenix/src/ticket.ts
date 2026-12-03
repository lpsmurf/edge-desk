import { type MarginPreview, previewMarginWith } from "./margin.js";
import {
  type BuildMarketOrderInput,
  buildOrderWith,
  orderClient,
  type PhoenixOrderOptions,
  prepareOrder,
  type UnsignedOrderTx,
} from "./orders.js";
import { ticketReads } from "./session.js";

/**
 * An order plus its margin preview from one set of Phoenix reads (spec 004): one client, one
 * market-stats call and one trader snapshot per ticket, exchange metadata and assets from the
 * 60 s caches. The margin preview only runs once the order has been built, so a failed build
 * costs no margin calls. Margin never fails the ticket; it comes back unavailable instead.
 */
export async function buildOrderTicket(
  input: BuildMarketOrderInput,
  options: PhoenixOrderOptions = {},
): Promise<{ order: UnsignedOrderTx; margin: MarginPreview }> {
  const prepared = prepareOrder(input, options);
  const { client, release } = orderClient(prepared);
  try {
    const reads = ticketReads(client, prepared.authority);
    const order = await buildOrderWith(input, prepared, client, reads, options.now);
    const margin = await previewMarginWith(
      client,
      prepared.apiUrl,
      reads,
      input.symbol,
      input.side,
      order.summary.baseUnits,
      {
        maxSlippageBps: input.maxSlippageBps,
        builderBps: order.summary.builderBps,
        timeoutMs: prepared.timeoutMs,
      },
    );
    return { order, margin };
  } finally {
    release();
  }
}
