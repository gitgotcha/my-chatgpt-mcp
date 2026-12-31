// Localhost-only web admin server for RDS-JBryon (zero runtime dependencies).
//
// Reuses the MCP bridge's dynamic Windows proxy fetch, durable SQLite Outbox
// and service layer so every directory/snapshot mutation goes through the
// standard RDS-JBryon protocol and never bypasses D1/Queue consistency.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { API_VERSION, BUDGETS, PROTOCOL, isObject } from "../../services/rds-jbryon/src/contracts.js";
import { deepEqual } from "../../services/rds-jbryon/src/merge.js";
import { createRdsClient, LocalOutbox } from "../rds-jbryon-mcp/outbox.mjs";
import { createDynamicProxyFetch } from "../rds-jbryon-mcp/proxy-fetch.mjs";
import { createRdsService } from "../rds-jbryon-mcp/service.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = join(__dirname, "index.html");
const DEFAULT_PORT = 17890;

function defaultOutboxPath() {
  const base = process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share");
  return process.env.RDS_OUTBOX ?? join(base, "ReliableDriveSync", "rds-jbryon-outbox.sqlite");
}

function makeRequestId(prefix = "admin") {
  const stamp = Date.now().toString(36);
  const rand = randomBytes(4).toString("hex");
  return `req-${prefix}-${stamp}-${rand}`;
}

export function diffChanges(before, after) {
  const ops = [];
  function walk(prev, next, path) {
    if (deepEqual(prev, next)) return;
    if (isObject(prev) && isObject(next)) {
      const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
      for (const key of keys) {
        const hasPrev = Object.prototype.hasOwnProperty.call(prev, key);
        const hasNext = Object.prototype.hasOwnProperty.call(next, key);
        if (!hasNext) {
          ops.push({ op: "remove", path: [...path, key] });
        } else if (!hasPrev) {
          ops.push({ op: "set", path: [...path, key], value: next[key] });
        } else {
          walk(prev[key], next[key], [...path, key]);
        }
      }
      return;
    }
    ops.push({ op: "set", path, value: next });
  }
  walk(before ?? {}, after ?? {}, []);
  if (ops.length <= BUDGETS.maxPatchOperations) return ops;

  // Compact to top-level keys if a huge edit exceeds the per-request budget.
  const compacted = [];
  const prevRoot = isObject(before) ? before : {};
  const nextRoot = isObject(after) ? after : {};
  const keys = new Set([...Object.keys(prevRoot), ...Object.keys(nextRoot)]);
  for (const key of keys) {
    const hasPrev = Object.prototype.hasOwnProperty.call(prevRoot, key);
    const hasNext = Object.prototype.hasOwnProperty.call(nextRoot, key);
    if (!hasNext) {
      compacted.push({ op: "remove", path: [key] });
    } else if (!hasPrev || !deepEqual(prevRoot[key], nextRoot[key])) {
      compacted.push({ op: "set", path: [key], value: nextRoot[key] });
    }
  }
  if (compacted.length <= BUDGETS.maxPatchOperations) return compacted;
  return [{ op: "set", path: [], value: after }];
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

function isAllowedHost(host) {
  if (!host) return true;
  const hostname = host.split(":")[0].toLowerCase();
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function isAllowedOrigin(origin, host) {
  if (!isAllowedHost(host)) return false;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return false;
    return !host || parsed.host === host;
  } catch {
    return false;
  }
}

async function readJsonBody(req, maxBytes = 512 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > maxBytes) {
      const err = new Error("payload_too_large");
      err.code = "payload_too_large";
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error("invalid_json");
    err.code = "invalid_json";
    err.status = 400;
    throw err;
  }
}

async function listAllNodes(service, parentId) {
  const nodes = [];
  let cursor = null;
  let catalogRevision = null;
  let page = 0;
  while (page < 50) {
    const params = { parentId: parentId ?? null, limit: 50 };
    if (cursor) params.cursor = cursor;
    const result = await service.query("directory.list", params);
    catalogRevision = result?.catalogRevision ?? catalogRevision;
    nodes.push(...(result?.nodes ?? []));
    if (result?.complete || !result?.nextCursor) break;
    cursor = result.nextCursor;
    page += 1;
  }
  return { parentId: parentId ?? null, nodes, catalogRevision };
}

function errorPayloadOf(error) {
  const code = typeof error?.code === "string" && error.code ? error.code : "internal_error";
  const causeCode = typeof error?.cause?.code === "string" && error.cause.code ? error.cause.code : null;
  return { ok: false, error: causeCode ? `${code}:${causeCode}` : code, message: error?.message ?? code };
}

function httpStatusForError(error) {
  if (Number.isInteger(error?.status)) return error.status;
  const code = error?.code ?? "";
  if (code.startsWith("invalid_") || code === "unsupported_action") return 400;
  if (code.endsWith("_not_found")) return 404;
  if (code === "name_conflict" || code === "target_deleted") return 409;
  return 502;
}

export function createAdminServer({
  service,
  outbox,
  htmlProvider = () => readFileSync(INDEX_HTML_PATH, "utf8"),
  onShutdown = () => {}
}) {
  async function handleAction(body) {
    const action = body?.action;
    if (action === "retry_task") {
      if (typeof body.taskId !== "string" || !body.taskId.trim()) {
        const err = new Error("invalid_task_id");
        err.code = "invalid_task_id";
        throw err;
      }
      const result = await service.admin("task.retry", { taskId: body.taskId.trim() });
      return { ok: true, result };
    }

    const caps = await service.query("capabilities", {});
    const workspaceEpoch = caps?.workspaceEpoch;
    const requestId = makeRequestId();
    const base = {
      protocol: PROTOCOL,
      apiVersion: API_VERSION,
      workspaceEpoch,
      requestId
    };

    if (action === "create_directory") {
      const parentId = body.parentId ?? null;
      const name = String(body.name ?? "").trim();
      const kind = parentId === null ? "domain" : "directory";
      const request = { ...base, operation: "directory.create", target: { parentId, name, kind } };
      return { ok: true, requestId, result: await service.submit(request) };
    }

    if (action === "create_snapshot") {
      const parentId = body.parentId;
      if (typeof parentId !== "string" || !parentId) {
        const err = new Error("invalid_parent");
        err.code = "invalid_parent";
        throw err;
      }
      const name = String(body.name ?? "").trim();
      const content = body.content === undefined ? {} : body.content;
      if (!isObject(content)) {
        const err = new Error("invalid_snapshot_content");
        err.code = "invalid_snapshot_content";
        throw err;
      }
      const request = {
        ...base,
        operation: "snapshot.create",
        target: { parentId, name },
        ...(Object.keys(content).length > 0 ? { changes: [{ op: "set", path: [], value: content }] } : {})
      };
      return { ok: true, requestId, result: await service.submit(request) };
    }

    if (action === "rename_directory") {
      const nodeId = String(body.nodeId ?? "");
      const name = String(body.name ?? "").trim();
      const request = { ...base, operation: "directory.rename", target: { nodeId, name } };
      return { ok: true, requestId, result: await service.submit(request) };
    }

    if (action === "move_directory") {
      const nodeId = String(body.nodeId ?? "");
      const parentId = body.parentId ?? null;
      const request = { ...base, operation: "directory.move", target: { nodeId, parentId } };
      return { ok: true, requestId, result: await service.submit(request) };
    }

    if (action === "delete_node") {
      const nodeId = String(body.nodeId ?? "");
      const operation = body.kind === "snapshot" ? "snapshot.delete" : "directory.delete";
      const request = { ...base, operation, target: { nodeId } };
      return { ok: true, requestId, result: await service.submit(request) };
    }

    if (action === "save_snapshot") {
      const nodeId = String(body.nodeId ?? "");
      const baseRevision = Number(body.baseRevision);
      if (!Number.isInteger(baseRevision) || baseRevision < 0) {
        const err = new Error("invalid_base_revision");
        err.code = "invalid_base_revision";
        throw err;
      }
      if (!isObject(body.before) || !isObject(body.after)) {
        const err = new Error("invalid_snapshot_content");
        err.code = "invalid_snapshot_content";
        throw err;
      }
      const changes = diffChanges(body.before, body.after);
      if (changes.length === 0) return { ok: true, noop: true };
      const request = {
        ...base,
        operation: "snapshot.patch",
        target: { nodeId },
        baseRevision,
        changes
      };
      return { ok: true, requestId, changesCount: changes.length, result: await service.submit(request) };
    }

    const err = new Error("unsupported_action");
    err.code = "unsupported_action";
    throw err;
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
      sendJson(res, 403, { ok: false, error: "forbidden_origin" });
      return;
    }

    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = htmlProvider();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store"
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, { ok: true, product: "rds-jbryon-admin" });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/capabilities") {
        const capabilities = await service.query("capabilities", {});
        sendJson(res, 200, { ok: true, capabilities });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/nodes") {
        const rawParent = url.searchParams.get("parentId");
        const parentId = !rawParent || rawParent === "null" ? null : rawParent;
        const data = await listAllNodes(service, parentId);
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/snapshot") {
        const nodeId = url.searchParams.get("nodeId") ?? "";
        const data = await service.query("snapshot.read", { nodeId });
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/history") {
        const nodeId = url.searchParams.get("nodeId") ?? "";
        const limit = Number(url.searchParams.get("limit")) || 30;
        const data = await service.query("snapshot.history", { nodeId, limit });
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/conflicts") {
        const status = url.searchParams.get("status") || "open";
        const nodeId = url.searchParams.get("nodeId");
        const params = { status };
        if (nodeId) params.nodeId = nodeId;
        const data = await service.query("conflict.list", params);
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/outbox") {
        const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit")) || 50, 200));
        const rows = outbox.list({ limit: 200 })
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
          .slice(0, limit);
        sendJson(res, 200, { ok: true, requests: rows });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        const requestId = url.searchParams.get("requestId") ?? "";
        const status = await service.status(requestId);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/request") {
        const body = await readJsonBody(req);
        const result = await handleAction(body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/shutdown") {
        sendJson(res, 200, { ok: true });
        setTimeout(onShutdown, 120);
        return;
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (error) {
      sendJson(res, httpStatusForError(error), errorPayloadOf(error));
    }
  });
}

async function main() {
  const url = process.env.RDS_URL;
  const token = process.env.RDS_TOKEN;
  if (!url || !token) {
    process.stderr.write("RDS_URL and RDS_TOKEN are required\n");
    process.exitCode = 2;
    return;
  }
  const port = Number(process.env.RDS_ADMIN_PORT) || DEFAULT_PORT;
  const outbox = new LocalOutbox({ path: defaultOutboxPath(), owner: `rds-jbryon-admin-${process.pid}` });
  const service = createRdsService({
    outbox,
    client: createRdsClient({ baseUrl: url, token, fetchImpl: createDynamicProxyFetch() })
  });
  const stopAutoSend = service.startAutoSend({ intervalMs: 30_000 });

  let server;
  const shutdown = () => {
    stopAutoSend();
    server?.close(() => {
      service.close();
      process.exit(0);
    });
    setTimeout(() => {
      service.close();
      process.exit(0);
    }, 1_000).unref();
  };

  server = createAdminServer({ service, outbox, onShutdown: shutdown });
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    process.stdout.write(`RDS-JBryon Admin listening at http://127.0.0.1:${address.port}\n`);
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (entryUrl && entryUrl === import.meta.url) {
  await main();
}
