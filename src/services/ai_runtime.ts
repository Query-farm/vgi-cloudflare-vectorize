/** Shared bounded row execution for the browser and AI service adapters. */

import type { OutputCollector } from "@query-farm/vgi-rpc";
import { CloudflareClient, SECRET_TYPE } from "../cloudflare.ts";
import { serviceTags } from "../service.ts";
import {
  batchFromColumns,
  defineRowTransformFunction,
  defineTableFunction,
  FunctionStability,
  moreOutputMetadata,
  parentRowsMetadata,
  type RowTransformProcessParams,
  utf8,
  type VgiDataType,
  type VgiFunction,
  type VgiSchema,
} from "../vgi.ts";

export type ResultRow = Record<string, unknown>;
export type Options = Record<string, unknown>;
export interface Page {
  rows: ResultRow[];
  cursor?: string | null;
}
export interface NamedOption {
  type: VgiDataType;
  default: unknown;
  description: string;
  constraint?: { ge?: number; le?: number; choices?: string[] };
}
export interface RemoteSpec {
  service: string;
  name: string;
  title: string;
  description: string;
  docsUrl: string;
  input: Record<string, string>;
  options?: Record<string, NamedOption>;
  schema: VgiSchema;
  example: string;
  execute: (
    client: CloudflareClient,
    input: Record<string, string>,
    options: Options,
    cursor: string | null,
  ) => Promise<Page>;
}
interface Pending {
  input: Record<string, string>;
  parent: number;
  cursor: string | null;
  pages: number;
}
interface PagingState {
  pending: string;
}

/** Reject malformed payloads without including credential-bearing request contents. */
export function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`${label} must contain valid JSON`);
  }
}

export function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a nonempty string`);
  return value;
}

export function optionalString(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

export function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
  return value;
}

export function optionalNumber(value: unknown, label: string): number | null {
  return value === undefined || value === null ? null : finiteNumber(value, label);
}

export function optionString(options: Options, key: string): string {
  const value = options[key];
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

export function optionInteger(options: Options, key: string, minimum: number, maximum: number): number {
  const value = options[key];
  const number = typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${key} must be an integer from ${minimum} to ${maximum}`);
  }
  return number;
}

export function bytes(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Expected a binary API response");
  // These adapters request images/audio/PDFs, unlike KV/R2 where JSON can be an
  // intentional object body. Never turn a JSON API error into a successful BLOB.
  const prefix = new TextDecoder().decode(value.subarray(0, 64)).trimStart();
  if (prefix.startsWith("{") || prefix.startsWith("[")) {
    let isJson = false;
    try {
      JSON.parse(new TextDecoder().decode(value));
      isJson = true;
    } catch {
      // Non-JSON binary data can begin with any byte sequence.
    }
    if (isJson)
      throw new Error(
        "Binary endpoint returned JSON; inspect the API/model contract and use the JSON-output function where appropriate",
      );
  }
  return value;
}

export function base64Bytes(value: unknown, label: string): Uint8Array | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error(`${label} must contain canonical base64`);
  }
  const decoded = atob(value);
  if (btoa(decoded) !== value) throw new Error(`${label} must contain canonical base64`);
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

export function cursorString(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  throw new Error("The API returned an invalid pagination cursor");
}

/** Bound in-flight requests while preserving input order. */
export async function concurrentMap<T, R>(values: T[], run: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  await Promise.all(
    Array.from({ length: Math.min(4, values.length) }, async () => {
      while (!failed && next < values.length) {
        const index = next++;
        try {
          // The index was claimed synchronously inside the bounds check.
          results[index] = await run(values[index] as T, index);
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
          return;
        }
      }
    }),
  );
  // Drain calls already in flight before reporting failure. Starting further
  // paid operations after the RPC failed would obscure their outcome.
  if (failed) throw firstError;
  return results;
}

export function rowColumns(rows: ResultRow[], outputSchema: VgiSchema): Record<string, unknown[]> {
  return Object.fromEntries(
    outputSchema.fields.map((field) => [field.name, rows.map((row) => row[field.name] ?? null)]),
  );
}

function argumentMetadata(spec: RemoteSpec) {
  return {
    argDocs: {
      ...spec.input,
      ...Object.fromEntries(Object.entries(spec.options ?? {}).map(([k, v]) => [k, v.description])),
    },
    argDefaults: Object.fromEntries(Object.entries(spec.options ?? {}).map(([k, v]) => [k, v.default])),
    argConstraints: Object.fromEntries(
      Object.entries(spec.options ?? {})
        .filter(([, v]) => v.constraint !== undefined)
        .map(([k, v]) => [k, v.constraint ?? {}]),
    ),
    tags: serviceTags(spec.service, spec.title, spec.description, spec.schema, spec.docsUrl),
    examples: [{ sql: spec.example, description: spec.title }],
  };
}

/** One request per input row, at most four in flight, with cursor continuation. */
export function remoteRows(spec: RemoteSpec): VgiFunction {
  async function round(params: RowTransformProcessParams<Options>, state: PagingState, out: OutputCollector) {
    const pending = JSON.parse(state.pending) as Pending[];
    if (pending.length === 0) {
      out.emit(
        batchFromColumns(rowColumns([], params.outputSchema), params.outputSchema),
        moreOutputMetadata(false, parentRowsMetadata([], 0)),
      );
      return;
    }
    const client = new CloudflareClient(params.secrets);
    const results = await concurrentMap(pending, async (item) => {
      if (item.pages >= 100_000) throw new Error(`${spec.name}: pagination exceeded 100000 pages`);
      const page = await spec.execute(client, item.input, params.args, item.cursor);
      const next = page.cursor ?? null;
      if (next !== null && next === item.cursor) throw new Error(`${spec.name}: API repeated its pagination cursor`);
      return { item, page, next };
    });
    const rows: ResultRow[] = [];
    const parents: number[] = [];
    const remaining: Pending[] = [];
    for (const { item, page, next } of results) {
      rows.push(...page.rows);
      parents.push(...page.rows.map(() => item.parent));
      if (next !== null) remaining.push({ ...item, cursor: next, pages: item.pages + 1 });
    }
    state.pending = JSON.stringify(remaining);
    out.emit(
      batchFromColumns(rowColumns(rows, params.outputSchema), params.outputSchema),
      moreOutputMetadata(remaining.length > 0, parentRowsMetadata(parents, rows.length)),
    );
  }
  return defineRowTransformFunction<Options, PagingState>({
    name: spec.name,
    description: spec.description,
    args: Object.fromEntries(Object.keys(spec.input).map((name) => [name, utf8()])),
    namedArgs: Object.fromEntries(Object.entries(spec.options ?? {}).map(([name, value]) => [name, value.type])),
    ...argumentMetadata(spec),
    requiredSecrets: [SECRET_TYPE],
    stability: FunctionStability.VOLATILE,
    inputRowsPerCall: 16,
    onBind: () => ({ outputSchema: spec.schema }),
    initialState: () => ({ pending: "[]" }),
    process: async (params, batch, out, state) => {
      const pending: Pending[] = [];
      for (let i = 0; i < batch.numRows; i++) {
        const input: Record<string, string> = {};
        let skip = false;
        for (const key of Object.keys(spec.input)) {
          const value: unknown = batch.getChild(key)?.get(i);
          if (value === undefined || value === null) {
            skip = true;
            break;
          }
          input[key] = requiredString(value, key);
        }
        if (!skip) pending.push({ input, parent: i, cursor: null, pages: 0 });
      }
      state.pending = JSON.stringify(pending);
      await round(params, state, out);
    },
    resume: round,
  });
}

/** Explicit one-shot action; it is never executed at SQL bind or automatically retried. */
export function remoteAction(spec: RemoteSpec): VgiFunction {
  return defineTableFunction<Options, { done: boolean }>({
    name: spec.name,
    description: spec.description,
    args: {
      ...Object.fromEntries(Object.keys(spec.input).map((name) => [name, utf8()])),
      ...Object.fromEntries(Object.entries(spec.options ?? {}).map(([name, value]) => [name, value.type])),
    },
    ...argumentMetadata(spec),
    stability: FunctionStability.VOLATILE,
    onBind: (params) => ({
      outputSchema: spec.schema,
      ...(!params.resolvedSecretsProvided ? { lookupSecretTypes: [SECRET_TYPE] } : {}),
    }),
    initialState: () => ({ done: false }),
    process: async (params, state, out) => {
      if (state.done) {
        out.finish();
        return;
      }
      const input = Object.fromEntries(
        Object.keys(spec.input).map((key) => [key, requiredString(params.args[key], key)]),
      );
      const result = await spec.execute(new CloudflareClient(params.secrets), input, params.args, null);
      if (result.cursor) throw new Error(`${spec.name}: a one-shot action unexpectedly returned pagination`);
      state.done = true;
      out.emit(batchFromColumns(rowColumns(result.rows, params.outputSchema), params.outputSchema));
    },
  });
}
