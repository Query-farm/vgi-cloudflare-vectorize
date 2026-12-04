/** Runtime-neutral SDK imports: workerd must never load the Node stdio Worker. */

export type { Filter, SecretTypeDescriptor } from "@query-farm/vgi";
export * from "@query-farm/vgi/worker-cf";

import type { FunctionStability as Stability } from "@query-farm/vgi";

/** The SDK's Workers facade omits this string-valued metadata enum. */
export const FunctionStability = { VOLATILE: "VOLATILE" as Stability.VOLATILE } as const;
