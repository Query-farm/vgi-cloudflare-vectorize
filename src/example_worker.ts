/** Starter examples retained as regression fixtures, separate from production. */

import { serve } from "./cli.ts";
import { CATALOG } from "./example_catalog.ts";
import { CATALOG_DOC_LLM, SOURCE_URL, VERSION } from "./example_meta.ts";

if (import.meta.main) serve(CATALOG, { version: VERSION, doc: CATALOG_DOC_LLM, repositoryUrl: SOURCE_URL });
