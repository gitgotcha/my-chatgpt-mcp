// Dynamic proxy-aware fetch for RDS-JBryon (zero runtime dependencies).
//
// On Windows, VPN/proxy tools toggle system proxy settings or change ports
// while the MCP stdio process stays alive. Instead of freezing HTTPS_PROXY
// once at startup, resolve the active proxy dynamically (with a short cache)
// and force-refresh + retry once on connect-stage failures if the proxy changed.
import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import tls from "node:tls";

const DEFAULT_CACHE_TTL_MS = 5_000;
const REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const RETRYABLE_CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "proxy_connect_failed"
]);

function errorCodeOf(error) {
  if (typeof error?.code === "string" && error.code) return error.code;
  if (typeof error?.cause?.code === "string" && error.cause.code) return error.cause.code;
  return null;
}

export function parseWindowsInternetSettings(output) {
  const text = String(output ?? "");
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)\s*$/im.exec(text);
  const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/im.exec(text);
  const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+?)\s*$/im.exec(text);
  const enabled = enableMatch ? Number.parseInt(enableMatch[1], enableMatch[1].toLowerCase().startsWith("0x") ? 16 : 10) === 1 : false;
  return {
    enabled,
    server: serverMatch ? serverMatch[1].trim() : "",
    override: overrideMatch ? overrideMatch[1].trim() : ""
  };
}

function readWindowsInternetSettings() {
  try {
    const output = execFileSync("reg.exe", ["query", REG_KEY], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"]
    });
    return parseWindowsInternetSettings(output);
  } catch {
    return { enabled: false, server: "", override: "" };
  }
}

function matchesBypassPattern(hostname, rawPattern) {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  const host = hostname.toLowerCase();
  if (pattern === "*") return true;
  if (pattern === "<local>") return !host.includes(".");
  if (pattern.startsWith(".")) return host === pattern.slice(1) || host.endsWith(pattern);
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(host);
}

function isBypassed(hostname, overrideList, separator) {
  if (!overrideList) return false;
  return overrideList
    .split(separator)
    .some((entry) => matchesBypassPattern(hostname, entry));
}

function normalizeHttpProxyUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  const candidate = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href.replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function selectProxyForUrl(targetUrl, settings, env = process.env) {
  const url = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  const scheme = url.protocol === "https:" ? "https" : url.protocol === "http:" ? "http" : null;
  if (!scheme) return null;

  const explicitProxy = scheme === "https"
    ? (env.HTTPS_PROXY || env.https_proxy)
    : (env.HTTP_PROXY || env.http_proxy);
  if (explicitProxy) {
    const noProxy = env.NO_PROXY || env.no_proxy || "";
    if (isBypassed(url.hostname, noProxy, ",")) return null;
    return normalizeHttpProxyUrl(explicitProxy);
  }

  if (!settings?.enabled || !settings.server) return null;
  if (isBypassed(url.hostname, settings.override, ";")) return null;

  const rawServer = settings.server.trim();
  if (!rawServer.includes("=")) return normalizeHttpProxyUrl(rawServer);

  for (const part of rawServer.split(";")) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key === scheme) return normalizeHttpProxyUrl(value);
  }
  return null;
}

function toHeaderObject(headersInit, bodyBuffer) {
  const headers = new Headers(headersInit ?? {});
  const out = {};
  for (const [key, value] of headers.entries()) {
    out[key] = value;
  }
  if (bodyBuffer !== null && !headers.has("content-length")) {
    out["content-length"] = String(bodyBuffer.byteLength);
  }
  return out;
}

function toWebHeaders(nodeHeaders) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }
  return headers;
}

function abortReasonOf(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(typeof signal?.reason === "string" ? signal.reason : "aborted");
  error.name = signal?.reason?.name ?? "AbortError";
  return error;
}

function openConnectTunnel(proxyUrl, targetUrl, signal) {
  const transport = proxyUrl.protocol === "https:" ? https : http;
  const targetPort = targetUrl.port || "443";
  const authority = `${targetUrl.hostname}:${targetPort}`;
  const headers = { Host: authority };
  if (proxyUrl.username || proxyUrl.password) {
    const user = decodeURIComponent(proxyUrl.username);
    const pass = decodeURIComponent(proxyUrl.password);
    headers["Proxy-Authorization"] = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let tlsSocket;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };
    const onAbort = () => {
      const reason = abortReasonOf(signal);
      req?.destroy(reason);
      tlsSocket?.destroy(reason);
      finish(reject, reason);
    };
    if (signal?.aborted) {
      finish(reject, abortReasonOf(signal));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    req = transport.request({
      hostname: proxyUrl.hostname,
      port: proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: authority,
      headers,
      agent: false
    });

    req.once("connect", (res, socket) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        socket.destroy();
        const error = new Error(`proxy_connect_failed:${res.statusCode}`);
        error.code = "proxy_connect_failed";
        error.status = res.statusCode;
        finish(reject, error);
        return;
      }
      if (settled) {
        socket.destroy();
        return;
      }
      tlsSocket = tls.connect({
        socket,
        ...(isIP(targetUrl.hostname) ? {} : { servername: targetUrl.hostname })
      });
      const onTlsError = (error) => {
        tlsSocket.destroy();
        finish(reject, error);
      };
      tlsSocket.once("error", onTlsError);
      tlsSocket.once("secureConnect", () => {
        tlsSocket.off("error", onTlsError);
        finish(resolve, tlsSocket);
      });
    });

    req.once("error", (error) => finish(reject, error));
    req.end();
  });
}

async function requestViaHttpProxy(proxyUrlString, targetUrlString, init = {}) {
  const proxyUrl = new URL(proxyUrlString);
  const targetUrl = new URL(targetUrlString);
  const signal = init.signal;
  const method = init.method ?? "GET";
  const bodyBuffer = init.body === undefined || init.body === null
    ? null
    : Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body));
  const headers = toHeaderObject(init.headers, bodyBuffer);

  let tlsSocket = null;
  let tunnelAgent = null;
  if (targetUrl.protocol === "https:") {
    tlsSocket = await openConnectTunnel(proxyUrl, targetUrl, signal);
    // Node's https.request ignores options.createConnection when agent is false,
    // so attach the established TLS socket through a single-use Agent.
    tunnelAgent = new https.Agent({ keepAlive: false });
    tunnelAgent.createConnection = () => tlsSocket;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      tunnelAgent?.destroy();
      fn(value);
    };
    const onAbort = () => {
      const reason = abortReasonOf(signal);
      req?.destroy(reason);
      tlsSocket?.destroy();
      finish(reject, reason);
    };
    if (signal?.aborted) {
      tlsSocket?.destroy();
      finish(reject, abortReasonOf(signal));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const options = targetUrl.protocol === "https:"
      ? {
        hostname: targetUrl.hostname,
        port: targetUrl.port || 443,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers,
        agent: tunnelAgent
      }
      : {
        hostname: proxyUrl.hostname,
        port: proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80),
        path: targetUrl.href,
        method,
        headers: { ...headers, host: targetUrl.host },
        agent: false
      };

    const transport = targetUrl.protocol === "https:"
      ? https
      : (proxyUrl.protocol === "https:" ? https : http);

    req = transport.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.once("error", (error) => finish(reject, error));
      res.once("end", () => {
        const body = Buffer.concat(chunks);
        const status = res.statusCode ?? 500;
        const nullBody = status === 204 || status === 205 || status === 304;
        finish(resolve, new Response(nullBody ? null : body, {
          status,
          statusText: res.statusMessage ?? "",
          headers: toWebHeaders(res.headers)
        }));
      });
    });

    req.once("error", (error) => {
      tlsSocket?.destroy();
      finish(reject, error);
    });
    if (bodyBuffer !== null) req.write(bodyBuffer);
    req.end();
  });
}

export function createDynamicProxyFetch({
  readSettings = process.platform === "win32" ? readWindowsInternetSettings : () => ({ enabled: false, server: "", override: "" }),
  directFetch = fetch,
  proxyFetch = requestViaHttpProxy,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  env = process.env,
  now = () => Date.now()
} = {}) {
  let cachedSettings = null;
  let cachedAt = -Infinity;

  function getSettings(forceRefresh = false) {
    const current = now();
    if (!forceRefresh && cachedSettings && (current - cachedAt) < cacheTtlMs) {
      return cachedSettings;
    }
    cachedSettings = readSettings();
    cachedAt = current;
    return cachedSettings;
  }

  function send(proxyUrl, url, init) {
    return proxyUrl ? proxyFetch(proxyUrl, url, init) : directFetch(url, init);
  }

  return async function dynamicFetch(url, init = {}) {
    const firstProxy = selectProxyForUrl(url, getSettings(false), env);
    try {
      return await send(firstProxy, url, init);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      const code = errorCodeOf(error);
      if (!code || !RETRYABLE_CONNECT_CODES.has(code)) throw error;
      const nextProxy = selectProxyForUrl(url, getSettings(true), env);
      if (nextProxy === firstProxy) throw error;
      return send(nextProxy, url, init);
    }
  };
}
