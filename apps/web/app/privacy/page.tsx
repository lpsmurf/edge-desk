import type { Metadata } from "next";

// Privacy notice for the hosted MCP server (spec 029 FR-020). Static text only.
export const metadata: Metadata = {
  title: "Privacy · Edge Desk hosted MCP server",
  description: "What the Edge Desk hosted MCP server stores, why, and how to ask for deletion.",
};

const CONTACT = "info@hfsp.xyz";

export default function PrivacyPage() {
  return (
    <main className="mx-auto max-w-2xl space-y-6 px-6 py-10 text-sm leading-relaxed text-dim">
      <div className="space-y-2">
        <a href="/" className="text-xs text-accent underline">
          ← Edge Desk
        </a>
        <h1 className="text-2xl font-semibold text-ink">Privacy: the hosted MCP server</h1>
        <p>
          This notice covers the hosted Edge Desk MCP server, the one you add to your AI agent by URL. The
          local (self-run) server stores nothing on our side.
        </p>
      </div>

      <section className="space-y-2">
        <h2 className="text-base font-medium text-ink">Sign-in</h2>
        <p>
          Sign-in is handled by WorkOS (AuthKit). Edge Desk never sees your password and never runs a login
          page. Your email address and name stay with WorkOS; Edge Desk receives only a WorkOS user ID in each
          access token.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-base font-medium text-ink">What Edge Desk stores</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>Your WorkOS user ID.</li>
          <li>
            Per day and per tool: how many calls you made, how many ended in an error, and how many were
            refused by a limit.
          </li>
        </ul>
        <p>
          These are kept for 90 days, only to enforce fair-use limits (per-minute and daily caps) and to block
          abuse.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-base font-medium text-ink">What Edge Desk does not store</h2>
        <p>
          No prompts, no tool inputs, no tool results, no wallet addresses and no IP addresses. Request logs
          hold only the time, the tool name, the response status and a daily-rotating anonymous tag, never the
          content of a request. Edge Desk never asks for, holds or stores a private key or seed phrase; you
          approve every order yourself, in PayBox or Solflare.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-base font-medium text-ink">Deletion and questions</h2>
        <p>
          To have your usage record deleted, or for any question about this notice, email{" "}
          <a className="text-accent underline" href={`mailto:${CONTACT}`}>
            {CONTACT}
          </a>{" "}
          from the address you sign in with. To delete your sign-in account itself, ask the same address; it
          is removed in WorkOS.
        </p>
      </section>

      <p className="text-xs">HFSP Labs · hfsp.xyz · Research software, not financial advice.</p>
    </main>
  );
}
