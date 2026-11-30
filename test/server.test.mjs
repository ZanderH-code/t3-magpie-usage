import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const accounts = [
  { id: "claude-1", provider: "claude", label: "Claude account", user: "claude@example.invalid", plan: "Pro", on: true },
  { id: "codex-1", provider: "codex", label: "Codex account", user: "codex@example.invalid", plan: "free", on: true },
  { id: "copilot-1", provider: "copilot", label: "Copilot Education", user: "copilot-user", plan: "Education", on: true },
  { id: "opencode-1", provider: "opencode-go", label: "oc_x…1234", on: true },
  { id: "mistral-1", provider: "mistral", label: "Vibe", user: "Vibe", plan: "Student", on: true },
  { id: "mistral-2", provider: "mistral", label: "Studio", user: "Studio", plan: "Student", on: true },
  { id: "zed-1", provider: "zed", label: "Zed Student", user: "zed-user", plan: "Student", on: true },
  { id: "deepseek-1", provider: "deepseek", label: "Disabled account", on: false },
];
const quotas = [
  { provider: "claude", name: "Claude Code", user: "claude@example.invalid", plan: "Pro", windows: [
    { name: "5 hours", used: 20, remaining: 80, resetsAt: "2030-01-01T00:00:00Z" },
    { name: "7 days", used: 40, remaining: 60, resetsAt: "2030-01-02T00:00:00Z" },
  ] },
  { provider: "codex", name: "ChatGPT", user: "codex@example.invalid", plan: "free", windows: [
    { name: "30 days", used: 12, remaining: 88, resetsAt: "2030-02-01T00:00:00Z" },
    { name: "Image generation", used: 0, remaining: 100, display: "Unknown", text: true },
  ] },
  { provider: "copilot", name: "Copilot", user: "copilot-user", plan: "Education", windows: [
    { name: "Premium requests", used: 25, remaining: 75, display: "50 / 200", resetsAt: "2030-03-01T00:00:00Z" },
    { name: "Chat requests", used: 0, remaining: 100, unlimited: true, display: "Unlimited" },
  ] },
  { provider: "opencode-go", name: "OpenCode Go", windows: [
    { name: "5 hours", used: 0, remaining: 100 },
    { name: "7 days", used: 15, remaining: 85 },
    { name: "Month", used: 60, remaining: 40, resetsAt: "2030-04-01T00:00:00Z" },
  ] },
  { provider: "mistral", name: "Mistral", user: "Vibe", plan: "Student", windows: [
    { name: "Month", used: 46.3268, remaining: 53.6732, amount: 69.49, limit: 150, unit: "USD", resetsAt: "2030-04-01T00:00:00Z" },
  ] },
  { provider: "mistral", name: "Mistral", user: "Studio", plan: "Student", windows: [
    { name: "API · Month", used: 45.91, remaining: 54.09, amount: 6.89, limit: 15, unit: "USD", resetsAt: "2030-04-01T00:00:00Z" },
  ] },
  { provider: "zed", name: "Zed", user: "zed-user", plan: "Student", windows: [] },
  { provider: "deepseek", name: "DeepSeek", windows: [
    { name: "Month", used: 10, remaining: 90 },
  ] },
];

let magpie;
let bridge;
let bridgeKey;
let bridgePort;
let bridgeOutput = "";

before(async () => {
  magpie = createServer((req, res) => {
    const body = req.url === "/v1/magpie/accounts" ? accounts : req.url === "/v1/magpie/quotas" ? quotas : null;
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: body }));
  });
  magpie.listen(0, "127.0.0.1");
  await once(magpie, "listening");
  const magpiePort = magpie.address().port;

  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  bridgePort = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  bridgeKey = "unit-test-local-key";
  bridge = spawn(process.execPath, [new URL("../server.mjs", import.meta.url).pathname], {
    env: { ...process.env, MAGPIE_URL: `http://127.0.0.1:${magpiePort}`, PORT: String(bridgePort), MANAGEMENT_KEY: bridgeKey },
    stdio: ["ignore", "pipe", "pipe"],
  });
  bridge.stdout.setEncoding("utf8").on("data", (chunk) => { bridgeOutput += chunk; });
  bridge.stderr.setEncoding("utf8").on("data", (chunk) => { bridgeOutput += chunk; });
  const readyUrl = `http://127.0.0.1:${bridgePort}/health`;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (bridge.exitCode !== null) throw new Error(`bridge exited early: ${bridgeOutput}`);
    try {
      const response = await fetch(readyUrl);
      if (response.ok) return;
    } catch {}
    await delay(50);
  }
  throw new Error(`bridge did not become ready: ${bridgeOutput}`);
});

after(async () => {
  if (bridge && bridge.exitCode === null) bridge.kill("SIGTERM");
  if (bridge) await Promise.race([once(bridge, "exit"), delay(2_000)]);
  if (magpie?.listening) await new Promise((resolve) => magpie.close(resolve));
});

async function management(path, payload) {
  const response = await fetch(`http://127.0.0.1:${bridgePort}${path}`, {
    method: payload ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${bridgeKey}`,
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  return response.json();
}

test("health exposes provider counts without credentials", async () => {
  const response = await fetch(`http://127.0.0.1:${bridgePort}/health`);
  const health = await response.json();
  assert.equal(health.ok, true);
  assert.equal(health.supportedAccounts, 2);
  assert.equal(health.httpQuotaAccounts, 3);
  assert.equal(JSON.stringify(health).includes(bridgeKey), false);
});

test("management auth-files returns only native Claude and Codex drivers", async () => {
  const result = await management("/v0/management/auth-files");
  assert.deepEqual(result.files.map((file) => file.provider), ["claude", "codex"]);
  assert.equal(result.files.some((file) => /Copilot|Zed/.test(file.id)), false);
});

test("API-call translates Claude and Codex quota shapes", async () => {
  const { files } = await management("/v0/management/auth-files");
  const claude = await management("/v0/management/api-call", {
    auth_index: files[0].auth_index,
    method: "GET",
    url: "https://api.anthropic.com/api/oauth/usage",
  });
  const codex = await management("/v0/management/api-call", {
    auth_index: files[1].auth_index,
    method: "GET",
    url: "https://chatgpt.com/backend-api/wham/usage",
  });
  assert.equal(claude.status_code, 200);
  assert.equal(JSON.parse(claude.body).five_hour.utilization, 20);
  assert.equal(codex.status_code, 200);
  assert.equal(JSON.parse(codex.body).rate_limit.primary_window.limit_window_seconds, 30 * 86400);
  const unsupported = await management("/v0/management/api-call", {
    auth_index: "magpie:generic:copilot:copilot-1",
    method: "GET",
    url: "https://example.invalid/usage",
  });
  assert.equal(unsupported.status_code, 404);
});

test("management endpoints reject a missing bearer key", async () => {
  const response = await fetch(`http://127.0.0.1:${bridgePort}/v0/management/auth-files`);
  assert.equal(response.status, 401);
});

test("HTTP quota endpoint exposes non-native providers in T3 HttpQuotaResponse v1 shape", async () => {
  const unauthorized = await fetch(`http://127.0.0.1:${bridgePort}/v1/quota`);
  assert.equal(unauthorized.status, 401);

  const payload = await management("/v1/quota");
  assert.equal(payload.version, 1);
  assert.deepEqual(
    payload.accounts.map((account) => account.id),
    ["magpie:copilot:copilot-1", "magpie:opencode-go:opencode-1", "magpie:mistral"],
  );

  const [copilot, opencode, mistral] = payload.accounts;
  assert.equal(copilot.label, "Copilot · Copilot Education");
  assert.deepEqual(copilot.windows, [
    {
      id: "premium-requests",
      kind: "other",
      label: "Premium requests (50 / 200)",
      usedPercent: 25,
      resetsAt: "2030-03-01T00:00:00Z",
    },
  ]);

  assert.equal(opencode.label, "OpenCode Go");
  assert.deepEqual(opencode.windows, [
    { id: "5-hours", kind: "session", label: "5 hours", usedPercent: 0 },
    { id: "7-days", kind: "weekly", label: "7 days", usedPercent: 15 },
    { id: "month", kind: "monthly", label: "Month", usedPercent: 60, resetsAt: "2030-04-01T00:00:00Z" },
  ]);
  assert.equal("resetsAt" in opencode.windows[0], false);

  assert.equal(mistral.label, "Mistral");
  assert.deepEqual(mistral.windows, [
    {
      id: "vibe-month",
      kind: "monthly",
      label: "Vibe · Month ($69.49 / $150)",
      usedPercent: 46.33,
      resetsAt: "2030-04-01T00:00:00Z",
    },
    {
      id: "studio-api-month",
      kind: "monthly",
      label: "Studio · API · Month ($6.89 / $15)",
      usedPercent: 45.91,
      resetsAt: "2030-04-01T00:00:00Z",
    },
  ]);
});
