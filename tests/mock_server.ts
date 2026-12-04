/** External local fixture server used to verify the extracted production binary. */
import { handleBrowserAi } from "./browser_ai_fixture.ts";
import { handleDataSql } from "./data_sql_fixture.ts";
import { handleStorage } from "./storage_fixture.ts";

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (request.headers.get("Authorization") !== "Bearer test-token") {
      return Response.json({ success: false, errors: [{ message: "Unauthorized" }] }, { status: 401 });
    }
    for (const handler of [handleBrowserAi, handleDataSql, handleStorage]) {
      const response = await handler(request);
      if (response !== undefined) return response;
    }
    return Response.json(
      { success: false, errors: [{ message: `Unmocked route: ${new URL(request.url).pathname}` }] },
      { status: 404 },
    );
  },
});
process.stdout.write(`PORT:${server.port}\n`);
