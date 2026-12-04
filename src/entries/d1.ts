/** Independent d1 release entrypoint. */
import { serveService } from "./serve-service.ts";

if (import.meta.main) serveService("d1");
