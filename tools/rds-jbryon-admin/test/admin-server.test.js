import test from "node:test";
import assert from "node:assert/strict";
import { createAdminServer, diffChanges } from "../server.mjs";

function fakeDeps() {
  const submitted = [];
  const service = {
    async query(op, params) {
      if (op === "capabilities") {
        return { product: "RDS-JBryon", workspaceEpoch: "64e26321a520db12ad7c26368a234478", catalogRevision: 15 };
      }
      if (op === "directory.list") {
        if (!params.cursor) {
          return {
            catalogRevision: 15,
            nodes: [{ nodeId: "node_1", parentId: null, name: "project", kind: "domain", revision: 0 }],
            complete: false,
            nextCursor: "page2"
          };
        }
        return {
          catalogRevision: 15,
          nodes: [{ nodeId: "node_2", parentId: null, name: "knowledge", kind: "domain", revision: 0 }],
          complete: true,
          nextCursor: null
        };
      }
      if (op === "snapshot.read") {
        return { nodeId: params.nodeId, revision: 5, content: { status: "completed" } };
      }
      if (op === "snapshot.history") {
        return { nodeId: params.nodeId, currentRevision: 5, versions: [] };
      }
      if (op === "conflict.list") {
        return { conflicts: [] };
      }
      return {};
    },
    async submit(request) {
      submitted.push(request);
      return { requestId: request.requestId, local: "cloud_acknowledged" };
    },
    async status(requestId) {
      return { requestId, display: "projected", effect: "applied" };
    },
    async admin(op, params) {
      return { op, ...params };
    }
  };
  const outbox = {
    list() {
      return [
        { requestId: "req-a", updatedAt: "2026-12-31T01:00:00.000Z" },
        { requestId: "req-b", updatedAt: "2026-12-31T02:00:00.000Z" }
      ];
    }
  };
  return { service, outbox, submitted };
}

test("diffChanges computes minimal nested patches and compacts large diffs", () => {
  assert.deepEqual(diffChanges({ a: 1, b: { x: 1, y: 2 } }, { a: 1, b: { x: 1, y: 2 } }), []);
  assert.deepEqual(
    diffChanges({ a: 1, b: { x: 1, y: 2 }, drop: true }, { a: 1, b: { x: 2, y: 2 }, added: "ok" }),
    [
      { op: "set", path: ["b", "x"], value: 2 },
      { op: "remove", path: ["drop"] },
      { op: "set", path: ["added"], value: "ok" }
    ]
  );

  const before = { nested: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`k${i}`, i])) };
  const after = { nested: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`k${i}`, i + 1])) };
  assert.deepEqual(diffChanges(before, after), [{ op: "set", path: ["nested"], value: after.nested }]);
});

test("admin server enforces localhost origin/host, paginates nodes, and routes mutations", async () => {
  const { service, outbox, submitted } = fakeDeps();
  const server = createAdminServer({ service, outbox, htmlProvider: () => "<h1>ok</h1>" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const blocked = await fetch(`${base}/api/health`, { headers: { origin: "https://evil.example" } });
    assert.equal(blocked.status, 403);

    const nodes = await (await fetch(`${base}/api/nodes`)).json();
    assert.equal(nodes.ok, true);
    assert.deepEqual(nodes.nodes.map((n) => n.name), ["project", "knowledge"]);

    const outboxRes = await (await fetch(`${base}/api/outbox`)).json();
    assert.deepEqual(outboxRes.requests.map((r) => r.requestId), ["req-b", "req-a"]);

    const createDir = await (await fetch(`${base}/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "create_directory", parentId: null, name: "notes" })
    })).json();
    assert.equal(createDir.ok, true);
    assert.equal(submitted[0].operation, "directory.create");
    assert.deepEqual(submitted[0].target, { parentId: null, name: "notes", kind: "domain" });

    const createSnap = await (await fetch(`${base}/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "create_snapshot", parentId: "node_1", name: "a.json", content: { hello: "world" } })
    })).json();
    assert.equal(createSnap.ok, true);
    assert.equal(submitted[1].operation, "snapshot.create");
    assert.deepEqual(submitted[1].changes, [{ op: "set", path: [], value: { hello: "world" } }]);

    const delSnap = await (await fetch(`${base}/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete_node", nodeId: "node_9", kind: "snapshot" })
    })).json();
    assert.equal(delSnap.ok, true);
    assert.equal(submitted[2].operation, "snapshot.delete");

    const delDir = await (await fetch(`${base}/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete_node", nodeId: "node_1", kind: "directory" })
    })).json();
    assert.equal(delDir.ok, true);
    assert.equal(submitted[3].operation, "directory.delete");

    const noop = await (await fetch(`${base}/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "save_snapshot", nodeId: "node_9", baseRevision: 5, before: { a: 1 }, after: { a: 1 } })
    })).json();
    assert.deepEqual(noop, { ok: true, noop: true });

    const save = await (await fetch(`${base}/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "save_snapshot", nodeId: "node_9", baseRevision: 5, before: { a: 1 }, after: { a: 2 } })
    })).json();
    assert.equal(save.ok, true);
    assert.equal(submitted[4].operation, "snapshot.patch");
    assert.equal(submitted[4].baseRevision, 5);
    assert.deepEqual(submitted[4].changes, [{ op: "set", path: ["a"], value: 2 }]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
