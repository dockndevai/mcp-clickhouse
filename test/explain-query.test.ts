import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CHClient } from "../src/clickhouse/client.js";
import type { AppConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";

function config(over: Partial<AppConfig["security"]> = {}, database = "app"): AppConfig {
  return {
    connection: { url: "http://localhost:8123", username: "u", password: "p", database, requestTimeout: 1000 },
    security: {
      mode: "read-only",
      databaseAllowlist: [],
      protectedDatabases: ["system"],
      allowDelete: false,
      dryRun: false,
      maxRows: 1000,
      auditLog: false,
      requireHumanApproval: false,
      ...over,
    },
  };
}

async function connect(cfg: AppConfig) {
  const { server } = buildServer(cfg);
  const client = new Client({ name: "t", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "decline" as const }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client };
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true;

afterEach(() => vi.restoreAllMocks());

function spyRead() {
  return vi.spyOn(CHClient.prototype, "runReadQuery").mockResolvedValue({ rows: 0, data: [], truncatedAtMaxRows: false });
}

describe("explain_query", () => {
  it("defaults to EXPLAIN PLAN and runs through the same read path (readonly + row cap)", async () => {
    const read = spyRead();
    const { client } = await connect(config({ maxRows: 42 }));
    const res = await client.callTool({ name: "explain_query", arguments: { sql: "SELECT * FROM app.t" } });
    expect(isErr(res), text(res)).toBe(false);
    expect(read).toHaveBeenCalledWith("EXPLAIN PLAN SELECT * FROM app.t", 42);
  });

  it("builds PIPELINE / AST / SYNTAX / ESTIMATE / QUERY_TREE statements", async () => {
    const read = spyRead();
    const { client } = await connect(config());
    const cases: Array<[string, string]> = [
      ["PIPELINE", "EXPLAIN PIPELINE SELECT 1"],
      ["AST", "EXPLAIN AST SELECT 1"],
      ["SYNTAX", "EXPLAIN SYNTAX SELECT 1"],
      ["ESTIMATE", "EXPLAIN ESTIMATE SELECT 1"],
      ["QUERY_TREE", "EXPLAIN QUERY TREE SELECT 1"],
    ];
    for (const [type, expected] of cases) {
      read.mockClear();
      const res = await client.callTool({ name: "explain_query", arguments: { sql: "SELECT 1", type } });
      expect(isErr(res), `${type}: ${text(res)}`).toBe(false);
      expect(read).toHaveBeenCalledWith(expected, 1000);
    }
  });

  it("applies indexes/actions settings only for PLAN", async () => {
    const read = spyRead();
    const { client } = await connect(config());
    await client.callTool({ name: "explain_query", arguments: { sql: "SELECT 1", indexes: true, actions: true } });
    expect(read).toHaveBeenCalledWith("EXPLAIN PLAN indexes = 1, actions = 1 SELECT 1", 1000);

    read.mockClear();
    await client.callTool({ name: "explain_query", arguments: { sql: "SELECT 1", type: "AST", indexes: true } });
    expect(read).toHaveBeenCalledWith("EXPLAIN AST SELECT 1", 1000);
  });

  it("refuses a write/destructive statement", async () => {
    const read = spyRead();
    const { client } = await connect(config());
    const res = await client.callTool({ name: "explain_query", arguments: { sql: "DROP TABLE app.t" } });
    expect(isErr(res)).toBe(true);
    expect(text(res)).toMatch(/not read-only/);
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses multiple statements", async () => {
    const read = spyRead();
    const { client } = await connect(config());
    const res = await client.callTool({ name: "explain_query", arguments: { sql: "SELECT 1; SELECT 2" } });
    expect(isErr(res)).toBe(true);
    expect(text(res)).toMatch(/multiple statements/);
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses an already-EXPLAIN statement so it is never double-wrapped", async () => {
    const read = spyRead();
    const { client } = await connect(config());
    const res = await client.callTool({ name: "explain_query", arguments: { sql: "EXPLAIN SELECT 1" } });
    expect(isErr(res)).toBe(true);
    expect(text(res)).toMatch(/not an EXPLAIN statement/);
    expect(read).not.toHaveBeenCalled();
  });

  it("enforces CLICKHOUSE_DATABASE_ALLOWLIST against the explained statement's databases", async () => {
    const read = spyRead();
    const { client } = await connect(config({ databaseAllowlist: ["app"] }));
    const res = await client.callTool({ name: "explain_query", arguments: { sql: "SELECT * FROM other.t" } });
    expect(isErr(res)).toBe(true);
    expect(text(res)).toMatch(/allowlist/i);
    expect(read).not.toHaveBeenCalled();
  });

  it("is registered as a read tool, available in read-only mode", async () => {
    spyRead();
    const { client } = await connect(config({ mode: "read-only" }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("explain_query");
  });
});
