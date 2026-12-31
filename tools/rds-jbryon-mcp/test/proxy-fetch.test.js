import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  createDynamicProxyFetch,
  parseWindowsInternetSettings,
  selectProxyForUrl
} from "../proxy-fetch.mjs";

test("parseWindowsInternetSettings handles enabled, disabled, and missing fields", () => {
  const enabled = parseWindowsInternetSettings([
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    127.0.0.1:7890",
    "    ProxyOverride    REG_SZ    localhost;127.*;*.local;<local>"
  ].join("\r\n"));
  assert.deepEqual(enabled, {
    enabled: true,
    server: "127.0.0.1:7890",
    override: "localhost;127.*;*.local;<local>"
  });

  const disabled = parseWindowsInternetSettings("    ProxyEnable    REG_DWORD    0x0\r\n");
  assert.deepEqual(disabled, { enabled: false, server: "", override: "" });
});

test("selectProxyForUrl handles env override, per-protocol entries, bypasses, and ignores socks", () => {
  const settings = {
    enabled: true,
    server: "http=127.0.0.1:7890;https=127.0.0.1:7891",
    override: "localhost;127.*;*.local;<local>"
  };

  assert.equal(selectProxyForUrl("https://rds.example.workers.dev/rds", settings, {}), "http://127.0.0.1:7891");
  assert.equal(selectProxyForUrl("http://rds.example.workers.dev/rds", settings, {}), "http://127.0.0.1:7890");
  assert.equal(selectProxyForUrl("https://127.0.0.1:8443/rds", settings, {}), null);
  assert.equal(selectProxyForUrl("https://internal/rds", settings, {}), null);
  assert.equal(
    selectProxyForUrl("https://rds.example.workers.dev/rds", settings, { HTTPS_PROXY: "http://127.0.0.1:9999" }),
    "http://127.0.0.1:9999"
  );
  assert.equal(
    selectProxyForUrl("https://rds.example.workers.dev/rds", settings, { HTTPS_PROXY: "http://127.0.0.1:9999", NO_PROXY: "*.workers.dev" }),
    null
  );
  assert.equal(
    selectProxyForUrl("https://rds.example.workers.dev/rds", { enabled: true, server: "socks=127.0.0.1:1080", override: "" }, {}),
    null
  );
});

test("createDynamicProxyFetch refreshes proxy settings and retries once when connect fails after proxy change", async () => {
  let clock = 0;
  let reads = 0;
  let settings = { enabled: true, server: "127.0.0.1:7890", override: "" };
  const calls = [];

  const dynamicFetch = createDynamicProxyFetch({
    readSettings: () => {
      reads += 1;
      return settings;
    },
    cacheTtlMs: 5_000,
    now: () => clock,
    env: {},
    proxyFetch: async (proxyUrl) => {
      calls.push(proxyUrl);
      // Simulate user turning off proxy right after first read.
      settings = { enabled: false, server: "", override: "" };
      const err = new Error("connect ECONNREFUSED 127.0.0.1:7890");
      err.code = "ECONNREFUSED";
      throw err;
    },
    directFetch: async () => {
      calls.push("direct");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
  });

  const res = await dynamicFetch("https://rds.example.workers.dev/rds", { method: "POST" });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, ["http://127.0.0.1:7890", "direct"]);
  assert.equal(reads, 2);

  // Within cache TTL, uses cached direct setting without re-reading.
  clock = 1_000;
  await dynamicFetch("https://rds.example.workers.dev/rds", { method: "POST" });
  assert.equal(reads, 2);

  // After cache TTL expires, refreshes settings.
  clock = 6_000;
  await dynamicFetch("https://rds.example.workers.dev/rds", { method: "POST" });
  assert.equal(reads, 3);
});

test("createDynamicProxyFetch does not retry when refreshed proxy is unchanged", async () => {
  let attempts = 0;
  const dynamicFetch = createDynamicProxyFetch({
    readSettings: () => ({ enabled: false, server: "", override: "" }),
    env: {},
    directFetch: async () => {
      attempts += 1;
      const err = new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
      throw err;
    }
  });

  await assert.rejects(() => dynamicFetch("https://rds.example.workers.dev/rds"), /fetch failed/);
  assert.equal(attempts, 1);
});

test("createDynamicProxyFetch tunnels http requests via local proxy and respects UTF-8 body length", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, echo: seen[0].body }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const dynamicFetch = createDynamicProxyFetch({
      readSettings: () => ({ enabled: true, server: `127.0.0.1:${port}`, override: "" }),
      env: {}
    });
    const payload = JSON.stringify({ note: "乔的测试" });
    const response = await dynamicFetch("http://rds.example.test/rds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, echo: payload });
    assert.equal(seen[0].url, "http://rds.example.test/rds");
    assert.equal(seen[0].body, payload);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("createDynamicProxyFetch reports proxy_connect_failed when HTTPS CONNECT is rejected", async () => {
  const proxy = http.createServer();
  proxy.on("connect", (_req, socket) => {
    socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    socket.end();
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address();

  try {
    const dynamicFetch = createDynamicProxyFetch({
      readSettings: () => ({ enabled: true, server: `127.0.0.1:${port}`, override: "" }),
      env: {}
    });
    await assert.rejects(
      () => dynamicFetch("https://rds.example.test/rds", { method: "POST", body: "{}" }),
      (error) => error.code === "proxy_connect_failed"
    );
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
  }
});
