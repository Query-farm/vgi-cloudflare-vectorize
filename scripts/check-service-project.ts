/** Exercise a fixed production entrypoint using the existing service SQL fixtures. */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVICE_NAMES } from "../src/catalog.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const profileFile = Bun.file(join(root, "release-profile.json"));
const profile = (await profileFile.exists()) ? await profileFile.json() : undefined;
const service = process.argv[2] ?? profile?.service;
if (!SERVICE_NAMES.includes(service)) throw new Error(`Choose a service: ${SERVICE_NAMES.join(", ")}`);
if (process.platform === "win32") throw new Error("The extracted service SQL gate requires a Unix host.");
const work = await mkdtemp(join(tmpdir(), `vgi-${service}-`));
const runner = process.env.HAYBARN_UNITTEST ?? join(root, ".tools/bin/haybarn-unittest");
const children: ReturnType<typeof Bun.spawn>[] = [];
const binary = process.argv[3] ? resolve(process.argv[3]) : join(work, "compiled-worker");
const command = async (args: string[], env: Record<string, string | undefined> = {}) => {
  const child = Bun.spawn(args, { cwd: root, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const timer = setTimeout(() => child.kill(), 120_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(`${args[0]} failed (${code})\n${stdout}\n${stderr}`);
    return `${stdout}${stderr}`;
  } finally {
    clearTimeout(timer);
  }
};
const server = async (args: string[], label: string, env: Record<string, string | undefined> = {}, cwd = root) => {
  const child = Bun.spawn(args, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: Bun.file(join(work, `${label}.log`)),
  });
  children.push(child);
  const timer = setTimeout(() => child.kill(), 20_000);
  try {
    const reader = child.stdout.getReader();
    let output = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done)
        throw new Error(
          `${label} exited before reporting its port: ${await readFile(join(work, `${label}.log`), "utf8")}`,
        );
      output += new TextDecoder().decode(value);
      const port = output.match(/PORT:(\d+)/)?.[1];
      if (port) return { child, url: `http://127.0.0.1:${port}` };
    }
  } finally {
    clearTimeout(timer);
  }
};
const quoteShell = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const sqlFile = ["d1", "basin"].includes(service)
  ? "data_sql"
  : ["browser", "ai", "ai_search", "agent_memory"].includes(service)
    ? "browser_ai"
    : "storage";
const temporaryTables = new Set<string>();
const blocks = (await readFile(join(root, `test/sql/${sqlFile}.test`), "utf8")).split(/\n\s*\n/).filter((block) => {
  if (!/^(?:statement|query)\b/m.test(block)) return false;
  const sql = block.split("\n----")[0] ?? "";
  // Canonical cross-service counters cannot be asserted through an isolated KV catalog.
  if (sql.includes("__fixture_counters")) return false;
  const services = [...sql.matchAll(/cloudflare_services\.([a-z0-9_]+)\./g)].map((match) => match[1]);
  if (services.length > 0) {
    if (!services.every((name) => name === service)) return false;
    const table = sql.match(/CREATE TEMP TABLE ([a-z0-9_]+)/)?.[1];
    if (table) temporaryTables.add(table);
    return true;
  }
  return (
    /\b(?:ATTACH|CREATE SECRET|DROP SECRET|DETACH)\b/.test(sql) ||
    [...temporaryTables].some((table) => new RegExp(`\\b${table}\\b`).test(sql))
  );
});
if (blocks.length < 4) throw new Error(`No substantive SQL fixture for ${service}`);

try {
  if (!process.argv[3]) await command(["bun", "build", `src/entries/${service}.ts`, "--compile", "--outfile", binary]);
  await command([binary, "--help"], { PATH: "/usr/bin:/bin" });
  for (const override of [["--service", "kv"], ["--service=kv"]]) {
    const rejected = Bun.spawn([binary, ...override], { stdout: "ignore", stderr: "pipe" });
    children.push(rejected);
    const timer = setTimeout(() => rejected.kill(), 5_000);
    try {
      const [code, message] = await Promise.all([rejected.exited, new Response(rejected.stderr).text()]);
      if (code === 0 || !message.includes("fixed Cloudflare service")) {
        throw new Error("Fixed entrypoint did not explicitly reject a service override");
      }
    } finally {
      clearTimeout(timer);
    }
  }
  await mkdir(join(work, "test"));
  await writeFile(
    join(work, "test/warm.test"),
    "statement ok\nINSTALL vgi FROM community;\n\nstatement ok\nINSTALL json FROM core;\n\nstatement ok\nINSTALL httpfs FROM core;\n",
  );
  await command([runner, "--keep-home", "--test-dir", work, "test/warm.test"]);
  await writeFile(join(work, "no-skip.json"), '{"skip_error_messages":["__required_service_sql_never_skip__"]}\n');
  for (const transport of ["stdio", "launch", "http"]) {
    const mock = await server(["bun", "run", "tests/mock_server.ts"], `${transport}-mock`);
    const shim = join(work, "worker");
    await writeFile(
      shim,
      `#!/bin/sh\nexport CLOUDFLARE_API_BASE=${quoteShell(mock.url)}\ncd ${quoteShell(dirname(binary))}\nexec ${quoteShell(binary)} "$@"\n`,
    );
    await chmod(shim, 0o755);
    const http =
      transport === "http"
        ? await server(
            [binary, "--http", "--port", "0"],
            "http",
            {
              CLOUDFLARE_API_BASE: mock.url,
              PATH: "/usr/bin:/bin",
            },
            dirname(binary),
          )
        : undefined;
    const location = http?.url ?? (transport === "launch" ? `launch:${shim}` : shim);
    const schemaCheck = `query T\nSELECT DISTINCT schema_name FROM duckdb_functions() WHERE database_name = 'cloudflare_services';\n----\n${service}`;
    const statements = [...blocks];
    const attach = statements.findIndex((block) => /\bATTACH\b/.test(block));
    statements.splice(attach + 1, 0, schemaCheck);
    const sql = `require-env CLOUDFLARE_SERVICES_WORKER\n\nstatement ok\nLOAD vgi;\n\nstatement ok\nLOAD json;\n\nstatement ok\nLOAD httpfs;\n\n${statements.join("\n\n")}\n`;
    await writeFile(join(work, "test/service.test"), sql);
    const output = await command(
      [runner, "--keep-home", "--test-dir", work, "--test-config", join(work, "no-skip.json"), "test/service.test"],
      { CLOUDFLARE_SERVICES_WORKER: location, PATH: "/usr/bin:/bin" },
    );
    if (!output.includes("All tests passed") || /No test cases matched|No tests ran|Skipped tests for/.test(output)) {
      throw new Error(`Incomplete ${service}/${transport} SQL execution\n${output}`);
    }
    process.stdout.write(`${service}/${transport}: ${output.match(/All tests passed[^\n]*/)?.[0]}\n`);
    mock.child.kill();
    http?.child.kill();
  }
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  await Promise.all(children.map((child) => child.exited));
  await rm(work, { recursive: true, force: true });
}
