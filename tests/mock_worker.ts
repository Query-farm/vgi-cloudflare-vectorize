/** Offline integration entry point; never used by production launchers. */
import { CATALOG } from "../src/catalog.ts";
import { serve } from "../src/cli.ts";
import { CATALOG_DOC_LLM, VERSION } from "../src/meta.ts";

// The server is external so a worker restart after an error cannot reset data
// and hide a replayed mutation. Pass its URL explicitly through the SQL command.
const argv = process.argv.slice(2);
const index = argv.indexOf("--mock-api-base");
const base = index === -1 ? undefined : argv[index + 1];
if (!base) throw new Error("Offline integration worker requires --mock-api-base");
const url = new URL(base);
if (
  url.protocol !== "http:" ||
  url.hostname !== "127.0.0.1" ||
  url.pathname !== "/" ||
  url.search ||
  url.hash ||
  url.username ||
  url.password
) {
  throw new Error("The fixture server must be an explicit HTTP loopback origin");
}
argv.splice(index, 2);
process.env.CLOUDFLARE_API_BASE = url.origin;
serve(CATALOG, { version: VERSION, doc: CATALOG_DOC_LLM }, argv);
