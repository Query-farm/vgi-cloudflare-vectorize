/** Independent k2 release entrypoint. */
import { serveService } from "./serve-service.ts";

if (import.meta.main) serveService("k2");
