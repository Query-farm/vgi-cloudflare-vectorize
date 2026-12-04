/** Independent agent_memory release entrypoint. */
import { serveService } from "./serve-service.ts";

if (import.meta.main) serveService("agent_memory");
