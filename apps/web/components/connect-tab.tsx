"use client";
import { useState } from "react";

// Setup guide for connecting Edge Desk's MCP server to an AI agent. Static text only: no keys, no network.
const REPO = "https://github.com/lpsmurf/edge-desk";
const PATH = "/absolute/path/to/edge-desk/apps/mcp/dist/index.js";

const CLIENTS = ["Claude Desktop", "Claude Code", "ChatGPT / Codex", "Other clients"] as const;
type Client = (typeof CLIENTS)[number];

// Hosted server URL (spec 029). Inlined at build time; the "By URL" option stays hidden until it is set.
const HOSTED_URL = process.env.NEXT_PUBLIC_EDGE_MCP_URL?.trim() ?? "";
const URL_CLIENTS = ["ChatGPT", "Claude", "Claude Code", "Codex", "Other remote clients"] as const;
type UrlClient = (typeof URL_CLIENTS)[number];
type Mode = "url" | "local";

const PROMPT =
  "Read the current hourly BTC Up/Down market on World, then evaluate it with Edge Desk's evaluate_world_market for a $1 stake. Show the verdict, fair value, edge after fees, and every input with its source and age.";

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
      className="absolute right-2 top-2 rounded border border-line bg-panel px-2 py-0.5 text-xs text-dim hover:text-ink"
    >
      {done ? "Copied" : "Copy"}
    </button>
  );
}

function Code({ children }: { children: string }) {
  return (
    <div className="relative mt-2">
      <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded border border-line bg-black/40 p-3 pr-16 text-xs leading-relaxed text-ink">
        {children}
      </pre>
      <Copy text={children} />
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="flex gap-4 rounded-lg border border-line bg-panel p-4">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-accent text-sm text-accent">
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-1 text-sm text-dim">
        <h3 className="font-medium text-ink">{title}</h3>
        {children}
      </div>
    </li>
  );
}

const DESKTOP_JSON = `{
  "mcpServers": {
    "edge-desk": {
      "command": "node",
      "args": ["${PATH}"]
    }
  }
}`;

function ClientStep({ client }: { client: Client }) {
  if (client === "Claude Desktop")
    return (
      <>
        <p>
          Open Settings → Developer → Edit Config. This opens{" "}
          <code className="text-ink">~/Library/Application Support/Claude/claude_desktop_config.json</code> on
          macOS. Add Edge Desk, using the absolute path of your checkout, then restart the app.
        </p>
        <Code>{DESKTOP_JSON}</Code>
      </>
    );
  if (client === "Claude Code")
    return (
      <>
        <p>Run this once in a terminal, with the absolute path of your checkout:</p>
        <Code>{`claude mcp add edge-desk -- node ${PATH}`}</Code>
        <p>
          Check it with <code className="text-ink">/mcp</code> inside a session: edge-desk lists 11 tools.
        </p>
      </>
    );
  if (client === "ChatGPT / Codex")
    return (
      <>
        <p>
          This option runs Edge Desk on your own machine over stdio, so nothing about your use leaves it.{" "}
          {HOSTED_URL
            ? "ChatGPT's web app connects only to remote (HTTPS) servers: use the By URL option for it. Locally, use Codex, OpenAI's agent for your terminal:"
            : "ChatGPT's web app connects only to remote (HTTPS) MCP servers, so use Codex, OpenAI's agent for your terminal:"}
        </p>
        <Code>{`codex mcp add edge-desk -- node ${PATH}`}</Code>
        <p>
          Or add it to <code className="text-ink">~/.codex/config.toml</code>:
        </p>
        <Code>{`[mcp_servers.edge-desk]
command = "node"
args = ["${PATH}"]`}</Code>
      </>
    );
  return (
    <>
      <p>Any MCP client that runs local (stdio) servers works, such as Cursor or VS Code. Use:</p>
      <Code>{`command: node
args:    ${PATH}`}</Code>
    </>
  );
}

function UrlClientStep({ client }: { client: UrlClient }) {
  if (client === "ChatGPT")
    return (
      <p>
        In ChatGPT, open Settings → Apps &amp; Connectors (turn on Developer mode under Advanced if you do not
        see the option), create a connector, paste the URL above and choose OAuth as the authentication.
        ChatGPT then opens the sign-in page.
      </p>
    );
  if (client === "Claude")
    return (
      <p>
        In Claude, open Settings → Connectors → Add custom connector, paste the URL above, then click Connect
        and sign in.
      </p>
    );
  if (client === "Claude Code")
    return (
      <>
        <p>Add it once, then run /mcp inside a session and choose Authenticate to sign in:</p>
        <Code>{`claude mcp add --transport http edge-desk ${HOSTED_URL}`}</Code>
      </>
    );
  if (client === "Codex")
    return (
      <>
        <p>Add it, then sign in:</p>
        <Code>{`codex mcp add edge-desk --url ${HOSTED_URL}
codex mcp login edge-desk`}</Code>
      </>
    );
  return (
    <p>
      Any MCP client that supports remote servers over Streamable HTTP with OAuth sign-in works: add the URL
      above as a remote (HTTP) server and sign in when it asks.
    </p>
  );
}

function ByUrl() {
  const [client, setClient] = useState<UrlClient>("ChatGPT");
  return (
    <>
      <Pills options={URL_CLIENTS} value={client} onChange={setClient} label="AI client" />
      <ol className="space-y-3">
        <Step n={1} title="Copy the server URL">
          <Code>{HOSTED_URL}</Code>
        </Step>
        <Step n={2} title={`Add it to ${client}`}>
          <UrlClientStep client={client} />
        </Step>
        <Step n={3} title="Sign in">
          <p>
            The first time, your client opens a sign-in page (WorkOS). Edge Desk stores only your user ID and
            daily call counts to enforce fair-use limits; no prompts, inputs, wallet addresses or IPs. See the{" "}
            <a className="text-accent underline" href="/privacy">
              privacy notice
            </a>
            .
          </p>
        </Step>
        <Step n={4} title="Add World through PayBox, then ask your agent">
          <p>
            Connect PayBox to the same agent so it can read World markets (see{" "}
            <a className="text-accent underline" href="https://paybox.sh" target="_blank" rel="noreferrer">
              paybox.sh
            </a>
            ; choose an approval mode where you approve each transaction), then try:
          </p>
          <Code>{PROMPT}</Code>
        </Step>
      </ol>
      <p className="rounded-lg border border-line bg-panel p-4 text-sm text-dim">
        The hosted server is shared and rate limited, and it leaves some tools out: record_world_fill (it
        would write into a shared paper ledger), list_ideas and explain_idea (they would use Edge Desk's World
        data key for everyone), and the Polymarket reference for sports markets (off until the data terms
        allow it). The local option gives you every tool and your own private ledger.
      </p>
    </>
  );
}

function Pills<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: readonly T[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex flex-wrap gap-2">
      {options.map((c) => (
        <button
          key={c}
          type="button"
          role="tab"
          aria-selected={value === c}
          onClick={() => onChange(c)}
          className={`rounded-full border px-3 py-1 text-sm ${
            value === c ? "border-accent bg-accent/10 text-ink" : "border-line text-dim hover:text-ink"
          }`}
        >
          {c}
        </button>
      ))}
    </div>
  );
}

export function ConnectTab() {
  const [client, setClient] = useState<Client>("Claude Desktop");
  const [mode, setMode] = useState<Mode>(HOSTED_URL ? "url" : "local");
  return (
    <div className="mx-auto max-w-3xl space-y-6 py-2">
      <div className="space-y-2">
        <h2 className="text-xl font-semibold text-ink">Connect Edge Desk to your AI agent</h2>
        <p className="text-sm text-dim">
          Your agent reads World markets, asks Edge Desk whether the price is right, and prepares the trade.
          You approve every order yourself, in PayBox or Solflare. Edge Desk never asks for, holds or stores a
          key.
        </p>
      </div>

      {HOSTED_URL ? (
        <div role="tablist" aria-label="How to connect" className="flex flex-wrap gap-2">
          {(
            [
              ["url", "By URL (no install)"],
              ["local", "Local (every tool)"],
            ] as const
          ).map(([m, label]) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => setMode(m)}
              className={`rounded-lg border px-4 py-2 text-sm font-medium ${
                mode === m ? "border-accent bg-accent/10 text-ink" : "border-line text-dim hover:text-ink"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}

      {mode === "url" && HOSTED_URL ? <ByUrl /> : null}

      {mode === "local" ? (
        <Pills options={CLIENTS} value={client} onChange={setClient} label="AI client" />
      ) : null}

      <ol className={`space-y-3 ${mode === "local" ? "" : "hidden"}`}>
        <Step n={1} title="Get Edge Desk">
          <p>Needs Node 22 and pnpm. Clone the repo and build it:</p>
          <Code>{`git clone ${REPO}
cd edge-desk
pnpm install && pnpm build`}</Code>
        </Step>
        <Step n={2} title={`Add Edge Desk to ${client}`}>
          <ClientStep client={client} />
        </Step>
        <Step n={3} title="Add World through PayBox">
          <p>
            Connect PayBox to the same agent so it can read World markets and send orders to your PayBox
            approval queue. Follow PayBox's own setup at{" "}
            <a className="text-accent underline" href="https://paybox.sh" target="_blank" rel="noreferrer">
              paybox.sh
            </a>
            , and choose an approval mode where you approve each transaction.
          </p>
        </Step>
        <Step n={4} title="Ask your agent">
          <p>Try this prompt:</p>
          <Code>{PROMPT}</Code>
        </Step>
      </ol>

      <p className="text-xs text-dim">
        Placing World orders only works where World is available; PayBox checks your location before you sign.
        Research software, not financial advice. Full setup in the{" "}
        <a className="text-accent underline" href={REPO} target="_blank" rel="noreferrer">
          README
        </a>
        .
      </p>
    </div>
  );
}
