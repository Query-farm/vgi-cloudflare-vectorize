import { CloudflareClient, SECRET_TYPE } from "../cloudflare.ts";
import { serviceTags } from "../service.ts";
import {
  batchFromRows,
  defineTableFunction,
  FunctionStability,
  utf8,
  type VgiDataType,
  type VgiSchema,
} from "../vgi.ts";

export interface PageState {
  done: boolean;
  cursor: string;
  offset: number;
  page: number;
}

export interface ApiPage {
  rows: Record<string, unknown>[];
  more?: boolean;
}

/** A bounded API page per process turn; only positions cross the wire as state. */
export function storageTable<A extends { account_id: string }>(spec: {
  service: string;
  name: string;
  description: string;
  docsUrl: string;
  args: Record<string, VgiDataType>;
  defaults?: Record<string, unknown>;
  argDocs: Record<string, string>;
  constraints?: Parameters<typeof defineTableFunction<A, PageState>>[0]["argConstraints"];
  outputSchema: VgiSchema;
  examples: { sql: string; description: string }[];
  run: (client: CloudflareClient, args: A, state: PageState) => Promise<ApiPage>;
}) {
  return defineTableFunction<A, PageState>({
    name: spec.name,
    description: spec.description,
    args: { ...spec.args, account_id: utf8() },
    argDefaults: { ...spec.defaults, account_id: "" },
    argDocs: { ...spec.argDocs, account_id: "Cloudflare account ID; defaults to account_id in the DuckDB secret." },
    argConstraints: spec.constraints,
    stability: FunctionStability.VOLATILE,
    maxWorkers: 1,
    projectionPushdown: true,
    onBind: (params) => ({
      outputSchema: spec.outputSchema,
      ...(!params.resolvedSecretsProvided ? { lookupSecretTypes: [SECRET_TYPE] } : {}),
    }),
    initialState: () => ({ done: false, cursor: "", offset: 0, page: 1 }),
    process: async (params, state, out) => {
      if (state.done) {
        out.finish();
        return;
      }
      const result = await spec.run(new CloudflareClient(params.secrets), params.args, state);
      state.done = !result.more;
      out.emit(batchFromRows(result.rows, params.outputSchema));
    },
    tags: serviceTags(spec.service, spec.name, spec.description, spec.outputSchema, spec.docsUrl),
    examples: spec.examples,
  });
}

export function object(value: unknown, label = "response"): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label} to be a JSON object`);
  }
  return value as Record<string, unknown>;
}

export function array(value: unknown, label = "response"): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Expected ${label} to be an array`);
  return value;
}

export function text(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw new Error(`${label} must be ${allowEmpty ? "a string" : "a nonempty string"}`);
  }
  return value;
}

export function integer(value: unknown, label: string, min: number, max: number): number {
  const n = typeof value === "bigint" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be an integer from ${min} through ${max}`);
  }
  return n;
}

export function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${label} must contain valid JSON`);
  }
}

export function json(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

export function optionalText(value: unknown, label: string): string | null {
  return value === undefined || value === null ? null : text(value, label, true);
}

export function nullableBigInt(value: unknown, label: string): bigint | null {
  return value === undefined || value === null ? null : BigInt(integer(value, label, 0, Number.MAX_SAFE_INTEGER));
}

export function nextCursor(state: PageState, value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  const cursor = text(value, "next cursor");
  if (cursor === state.cursor) throw new Error("Cloudflare returned a repeated pagination cursor");
  state.cursor = cursor;
  return true;
}

export function stringArray(value: unknown, label: string, limit: number): string[] {
  const values = array(value, label);
  if (!values.length || values.length > limit) throw new Error(`${label} must contain between 1 and ${limit} items`);
  return values.map((v) => text(v, `${label} item`));
}

export function standardBase64(value: unknown, label: string): Uint8Array {
  const encoded = text(value, label, true);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error(`${label} is not standard padded base64`);
  }
  const decoded = atob(encoded);
  if (btoa(decoded) !== encoded) throw new Error(`${label} has noncanonical base64 padding bits`);
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

export function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
