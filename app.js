const PRESETS = {
  github: `curl -X GET "https://api.github.com/repos/vercel/next.js/issues?state=open&per_page=10" \\
  -H "Accept: application/vnd.github+json" \\
  -H "Authorization: Bearer EXAMPLE_TOKEN_PLACEHOLDER"`,
  stripe: `curl https://api.stripe.com/v1/invoices?status=open&limit=25 \\
  -H "Authorization: Bearer sk_test_EXAMPLE_KEY_PLACEHOLDER" \\
  -H "Stripe-Version: 2024-06-20"`,
  har: JSON.stringify({
    log: {
      entries: [
        {
          request: {
            method: "GET",
            url: "https://api.linear.app/graphql?token=lin_api_SECRET123",
            headers: [
              { name: "Authorization", value: "Bearer lin_api_SECRET123" },
              { name: "Cookie", value: "session_id=abc123xyz" },
              { name: "Content-Type", value: "application/json" }
            ]
          }
        }
      ]
    }
  }, null, 2)
};

const inputEl = document.getElementById("input-raw");
const outputEl = document.getElementById("output-code");
const bannerEl = document.getElementById("redaction-banner");
const readOnlyEl = document.getElementById("opt-readonly");
const copyBtn = document.getElementById("btn-copy");

let activeTab = "mcp";

const SECRET_HEADER_RE = /^(authorization|x-api-key|api-key|cookie|set-cookie|x-auth-token)$/i;
const SECRET_QUERY_RE = /^(token|api_key|apikey|secret|access_token|key)$/i;

function sanitizeUrl(rawUrl, redactedItems) {
  try {
    const u = new URL(rawUrl);
    for (const [k] of u.searchParams.entries()) {
      if (SECRET_QUERY_RE.test(k)) {
        u.searchParams.set(k, "<REDACTED>");
        redactedItems.push(`query:${k}`);
      }
    }
    return u;
  } catch {
    return null;
  }
}

function parseCurl(text) {
  const redacted = [];
  const urlMatch = text.match(/https?:\/\/[^\s"'\\]+/);
  const rawUrl = urlMatch ? urlMatch[0] : "https://api.example.com/v1/resource";
  const methodMatch = text.match(/(?:-X|--request)\s+([A-Z]+)/i);
  const method = (methodMatch ? methodMatch[1] : "GET").toUpperCase();

  const headers = {};
  const headerRe = /(?:-H|--header)\s+["']([^"']+)["']/g;
  let m;
  while ((m = headerRe.exec(text)) !== null) {
    const idx = m[1].indexOf(":");
    if (idx > 0) {
      const k = m[1].slice(0, idx).trim();
      const v = m[1].slice(idx + 1).trim();
      if (SECRET_HEADER_RE.test(k)) {
        headers[k] = "<REDACTED_ENV_VAR>";
        redacted.push(`header:${k}`);
      } else {
        headers[k] = v;
      }
    }
  }
  return { method, urlObj: sanitizeUrl(rawUrl, redacted), rawUrl, headers, redacted };
}

function parseHar(text) {
  const redacted = [];
  const data = JSON.parse(text);
  const entry = data?.log?.entries?.[0]?.request;
  if (!entry) throw new Error("No HAR request entries found");
  const headers = {};
  for (const h of entry.headers || []) {
    if (SECRET_HEADER_RE.test(h.name)) {
      headers[h.name] = "<REDACTED_ENV_VAR>";
      redacted.push(`header:${h.name}`);
    } else {
      headers[h.name] = h.value;
    }
  }
  return {
    method: (entry.method || "GET").toUpperCase(),
    urlObj: sanitizeUrl(entry.url, redacted),
    rawUrl: entry.url,
    headers,
    redacted,
  };
}

function buildOutputs(parsed, enforceReadOnly) {
  const blockedWrite = enforceReadOnly && !["GET", "HEAD", "OPTIONS"].includes(parsed.method);
  const safeMethod = blockedWrite ? "GET" : parsed.method;
  const host = parsed.urlObj ? parsed.urlObj.hostname : "api.example.com";
  const path = parsed.urlObj ? parsed.urlObj.pathname : "/v1/resource";
  const toolName = `${host.split(".")[0]}_${path.split("/").filter(Boolean).slice(-1)[0] || "query"}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_");

  const props = {};
  if (parsed.urlObj) {
    for (const [k, v] of parsed.urlObj.searchParams.entries()) {
      props[k] = { type: "string", description: `Query param (example: ${v})` };
    }
  }

  const mcp = {
    name: toolName,
    description: `Read-safe MCP tool generated from ${safeMethod} ${host}${path}`,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: props,
      additionalProperties: false,
    },
    _security: {
      originalMethod: parsed.method,
      enforcedReadOnly: enforceReadOnly,
      redactedFields: parsed.redacted,
    },
  };

  const openapi = {
    openapi: "3.1.0",
    info: { title: `${host} Read-Safe API`, version: "1.0.0" },
    servers: [{ url: parsed.urlObj ? parsed.urlObj.origin : "https://api.example.com" }],
    paths: {
      [path]: {
        [safeMethod.toLowerCase()]: {
          operationId: toolName,
          summary: `Auto-generated from ${safeMethod} ${path}`,
          parameters: Object.keys(props).map((name) => ({
            name,
            in: "query",
            required: false,
            schema: { type: "string" },
          })),
          responses: { "200": { description: "Successful JSON response" } },
        },
      },
    },
  };

  const config = {
    mcpServers: {
      [toolName]: {
        command: "npx",
        args: ["-y", "@oss-coalition/curl2mcp-server", "--spec", `./${toolName}.mcp.json`],
        env: {
          API_TOKEN: "<SET_YOUR_LOCAL_TOKEN_HERE>",
        },
      },
    },
  };

  return { mcp, openapi, config };
}

function render() {
  const raw = inputEl.value.trim();
  if (!raw) {
    outputEl.textContent = "// Paste a cURL command or .HAR JSON on the left to generate a Read-Safe MCP tool.";
    bannerEl.classList.add("hidden");
    return;
  }

  try {
    const parsed = raw.startsWith("{") ? parseHar(raw) : parseCurl(raw);
    const out = buildOutputs(parsed, readOnlyEl.checked);
    outputEl.textContent = JSON.stringify(out[activeTab], null, 2);

    if (parsed.redacted.length > 0) {
      bannerEl.textContent = `🛡️ Redacted ${parsed.redacted.length} secret(s): ${[...new Set(parsed.redacted)].join(", ")}`;
      bannerEl.classList.remove("hidden");
    } else {
      bannerEl.classList.add("hidden");
    }
  } catch (err) {
    outputEl.textContent = `// Parse error: ${err.message}`;
    bannerEl.classList.add("hidden");
  }
}

document.querySelectorAll(".chip").forEach((btn) => {
  btn.addEventListener("click", () => {
    inputEl.value = PRESETS[btn.dataset.preset];
    render();
  });
});

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    activeTab = tab.dataset.tab;
    render();
  });
});

inputEl.addEventListener("input", render);
readOnlyEl.addEventListener("change", render);
document.getElementById("btn-clear").addEventListener("click", () => {
  inputEl.value = "";
  render();
});

copyBtn.addEventListener("click", async () => {
  await navigator.clipboard.writeText(outputEl.textContent);
  copyBtn.textContent = "Copied!";
  setTimeout(() => (copyBtn.textContent = "Copy Output"), 1200);
});

inputEl.value = PRESETS.github;
render();
