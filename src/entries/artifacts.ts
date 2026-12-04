/** Independent artifacts release entrypoint. */
import { serveService } from "./serve-service.ts";

if (import.meta.main) serveService("artifacts");
