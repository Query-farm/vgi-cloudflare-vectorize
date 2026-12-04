/** CLI entry point for combined and service-specific workers. */
import { createCatalog } from "./catalog.ts";
import { serve } from "./cli.ts";
import { CATALOG_DOC_LLM, SOURCE_URL, VERSION } from "./meta.ts";

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const index = argv.indexOf("--service");
  let service: string | undefined;
  if (index !== -1) {
    service = argv[index + 1];
    if (!service || service.startsWith("--")) throw new Error("--service requires a service name");
    argv.splice(index, 2);
  }
  serve(createCatalog(service), { version: VERSION, doc: CATALOG_DOC_LLM, repositoryUrl: SOURCE_URL }, argv);
}
