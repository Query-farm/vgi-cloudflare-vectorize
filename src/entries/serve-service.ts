/** Fixed service entrypoints for independent standalone and hosted releases. */
import { createCatalog } from "../catalog.ts";
import { serve } from "../cli.ts";
import { SOURCE_URL, VERSION } from "../meta.ts";

export function serveService(service: string): void {
  const argv = process.argv.slice(2);
  if (argv.some((argument) => argument === "--service" || argument.startsWith("--service="))) {
    throw new Error("This release serves a fixed Cloudflare service; --service is not supported.");
  }
  const catalog = createCatalog(service);
  serve(catalog, { version: VERSION, doc: catalog.comment ?? service, repositoryUrl: SOURCE_URL }, argv);
}
