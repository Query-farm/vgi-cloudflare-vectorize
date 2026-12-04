/** Independent ai_search release entrypoint. */
import { serveService } from "./serve-service.ts";

if (import.meta.main) serveService("ai_search");
