"use client";
import { useState } from "react";

// Setup guide for connecting Edge Desk's MCP server to an AI agent. Static text only: no keys, no network.
const REPO = "https://github.com/lpsmurf/edge-desk";
const PATH = "/absolute/path/to/edge-desk/apps/mcp/dist/index.js";

/** The hosted server's URL (spec 029); the "By URL" option stays hidden until it is set at build time. */
const HOSTED_URL = process.env.NEXT_PUBLIC_EDGE_MCP_URL?.trim() || undefined;
const LOCAL_CLIENTS = ["Claude Desktop", "Claude Code", "ChatGPT / Codex", "Other clients"] as const;
const BY_URL = "By URL (no install)";
type Client = (typeof LOCAL_CLIENTS)[number] | typeof BY_URL;
const CLIENTS: readonly Client[] = HOSTED_URL ? [BY_URL, ...LOCAL_CLIENTS] : LOCAL_CLIENTS;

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

function ByUrlStep({ url }: { url: string }) {
  return (
    <>
      <p>Edge Desk runs a shared public server at this address. Nothing to install, no key, no sign-in:</p>
      <Code>{url}</Code>
      <p>
        <span className="text-ink">ChatGPT:</span> Settings → add a custom MCP server (developer mode), paste
        the URL, choose <span className="text-ink">No authentication</span>.
      </p>
      <p>
        <span className="text-ink">Claude:</span> Settings → Connectors → Add custom connector, paste the URL.
      </p>
      <p>
        <span className="text-ink">Claude Code:</span>
      </p>
      <Code>{`claude mcp add --transport http edge-desk ${url}`}</Code>
      <p>
        <span className="text-ink">Codex:</span>
      </p>
      <Code>{`codex mcp add edge-desk --url ${url}`}</Code>
      <p>Other clients: add a remote (Streamable HTTP) MCP server with this URL.</p>
      <p>
        The shared server is rate-limited and leaves out the tools that write your own paper ledger
        (record_world_fill) or use Edge Desk's World key (list_ideas, explain_idea). For every tool and a
        private ledger, use one of the local options. Never paste a key or seed phrase into any tool.
      </p>
    </>
  );
}

function ClientStep({ client }: { client: Client }) {
  if (client === BY_URL && HOSTED_URL) return <ByUrlStep url={HOSTED_URL} />;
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
          This option runs Edge Desk on your own machine over stdio. ChatGPT's web app only connects to hosted
          (HTTPS) MCP servers{HOSTED_URL ? ": use the By URL option for it" : ""}. With Codex, OpenAI's agent
          for your terminal:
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

export function ConnectTab() {
  const [client, setClient] = useState<Client>(HOSTED_URL ? BY_URL : "Claude Desktop");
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

      <div role="tablist" aria-label="AI client" className="flex flex-wrap gap-2">
        {CLIENTS.map((c) => (
          <button
            key={c}
            type="button"
            role="tab"
            aria-selected={client === c}
            onClick={() => setClient(c)}
            className={`rounded-full border px-3 py-1 text-sm ${
              client === c ? "border-accent bg-accent/10 text-ink" : "border-line text-dim hover:text-ink"
            }`}
          >
            {c}
          </button>
        ))}
      </div>

      <ol className="space-y-3">
        {client === BY_URL ? (
          <Step n={1} title="Nothing to install">
            <p>The hosted server already runs Edge Desk; your agent connects to it by URL.</p>
          </Step>
        ) : (
          <Step n={1} title="Get Edge Desk">
            <p>Needs Node 22 and pnpm. Clone the repo and build it:</p>
            <Code>{`git clone ${REPO}
cd edge-desk
pnpm install && pnpm build`}</Code>
          </Step>
        )}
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
          <Code>
            {
              "Read the current hourly BTC Up/Down market on World, then evaluate it with Edge Desk's evaluate_world_market for a $1 stake. Show the verdict, fair value, edge after fees, and every input with its source and age."
            }
          </Code>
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
