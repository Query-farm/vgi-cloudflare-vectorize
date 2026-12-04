/** Cloudflare Browser Run data-plane functions and asynchronous crawl lifecycle. */

import { accountPath, asArray, asObject, type CloudflareClient, jsonString, safeInteger } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { binary, float64, int64, schema, utf8 } from "../vgi.ts";
import {
  base64Bytes,
  bytes,
  cursorString,
  type Options,
  optionalNumber,
  optionalString,
  optionInteger,
  optionString,
  parseJson,
  type ResultRow,
  remoteAction,
  remoteRows,
  requiredString,
} from "./ai_runtime.ts";

const DOCS = "https://developers.cloudflare.com/browser-run/quick-actions/";
const COMMON = {
  account_id: {
    type: utf8(),
    default: "",
    description: "Cloudflare account ID; empty uses account_id from the secret.",
  },
  options_json: {
    type: utf8(),
    default: "{}",
    description: "Additional documented Browser Run request options as a JSON object; cannot override the source.",
  },
};
const SOURCE_OPTIONS = {
  ...COMMON,
  source_type: {
    type: utf8(),
    default: "url",
    description: "Interpret source as url (HTTP/HTTPS) or html.",
    constraint: { choices: ["url", "html"] },
  },
};

function path(client: CloudflareClient, options: Options, ...parts: string[]): string {
  return accountPath(client.accountId(optionString(options, "account_id") || undefined), "browser-run", ...parts);
}

/** Validate source/options without including page contents in validation errors. */
export function browserBody(source: string, options: Options): Record<string, unknown> {
  const body = asObject(parseJson(optionString(options, "options_json"), "options_json"));
  if ("url" in body || "html" in body)
    throw new Error("options_json cannot override url or html; use source and source_type");
  const type = optionString(options, "source_type");
  if (type === "url") {
    let url: URL;
    try {
      url = new URL(source);
    } catch {
      throw new Error("source must be an absolute HTTP or HTTPS URL");
    }
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("source must be an absolute HTTP or HTTPS URL");
  } else if (type !== "html") {
    throw new Error("source_type must be url or html");
  }
  return { ...body, [type]: source };
}

const textSchema = (name: string) => schema([column(name, utf8(), `Rendered page ${name}.`, false)]);

const content = remoteRows({
  service: "browser",
  name: "content",
  title: "Render Page HTML",
  docsUrl: `${DOCS}content-endpoint/`,
  description:
    "Render a URL or HTML document in Cloudflare's browser and return its HTML. NULL sources produce no row; paid calls are not automatically retried.",
  input: { source: "URL to render, or HTML when source_type is html." },
  options: SOURCE_OPTIONS,
  schema: textSchema("html"),
  example: "SELECT length(html) AS html_bytes FROM cloudflare_services.browser.content('https://example.com')",
  execute: async (client, input, options) => {
    const value = await client.result(path(client, options, "content"), {
      method: "POST",
      json: browserBody(input.source ?? "", options),
      retry: "never",
    });
    if (typeof value !== "string") throw new Error("HTML result must be a string");
    return { rows: [{ html: value }] };
  },
});

const markdown = remoteRows({
  service: "browser",
  name: "markdown",
  title: "Render Page Markdown",
  docsUrl: `${DOCS}markdown-endpoint/`,
  description:
    "Render each source and return its Markdown content. NULL sources produce no row; each non-NULL input may incur browser usage.",
  input: { source: "URL to render, or HTML when source_type is html." },
  options: SOURCE_OPTIONS,
  schema: textSchema("markdown"),
  example: "SELECT length(markdown) AS characters FROM cloudflare_services.browser.markdown('https://example.com')",
  execute: async (client, input, options) => {
    const value = await client.result(path(client, options, "markdown"), {
      method: "POST",
      json: browserBody(input.source ?? "", options),
      retry: "never",
    });
    if (typeof value !== "string") throw new Error("Markdown result must be a string");
    return { rows: [{ markdown: value }] };
  },
});

const links = remoteRows({
  service: "browser",
  name: "links",
  title: "Extract Page Links",
  docsUrl: `${DOCS}links-endpoint/`,
  description:
    "Return one row per link from a rendered source. Empty pages and NULL sources yield no rows; repeated input links retain their source-row association.",
  input: { source: "URL to render, or HTML when source_type is html." },
  options: SOURCE_OPTIONS,
  schema: schema([column("url", utf8(), "Link URL returned by Browser Run.", false)]),
  example: "SELECT url FROM cloudflare_services.browser.links('https://example.com') ORDER BY url",
  execute: async (client, input, options) => ({
    rows: asArray(
      await client.result(path(client, options, "links"), {
        method: "POST",
        json: browserBody(input.source ?? "", options),
        retry: "never",
      }),
    ).map((url) => ({ url: requiredString(url, "link URL") })),
  }),
});

export function scrapeRows(value: unknown): ResultRow[] {
  return asArray(value).flatMap((raw) => {
    const group = asObject(raw);
    const selector = requiredString(group.selector, "selector");
    return asArray(group.results).map((rawElement, index) => {
      const element = asObject(rawElement);
      return {
        selector,
        element_index: BigInt(index),
        text: optionalString(element.text, "element text"),
        html: optionalString(element.html, "element HTML"),
        attributes: jsonString(element.attributes ?? []),
        left: optionalNumber(element.left, "left"),
        top: optionalNumber(element.top, "top"),
        width: optionalNumber(element.width, "width"),
        height: optionalNumber(element.height, "height"),
      };
    });
  });
}

const scrape = remoteRows({
  service: "browser",
  name: "scrape",
  title: "Scrape CSS Elements",
  docsUrl: `${DOCS}scrape-endpoint/`,
  description:
    "Render each source and extract elements matching a CSS selector as rows, including text, HTML, attributes, and dimensions. NULL inputs produce no rows.",
  input: { source: "URL or HTML source.", selector: "CSS selector identifying elements to extract." },
  options: SOURCE_OPTIONS,
  schema: schema([
    column("selector", utf8(), "CSS selector used.", false),
    column("element_index", int64(), "Zero-based position within matching elements.", false),
    column("text", utf8(), "Element inner text."),
    column("html", utf8(), "Element inner HTML."),
    column("attributes", utf8(), "JSON array of attribute name/value objects.", false),
    ...["left", "top", "width", "height"].map((key) => column(key, float64(), `Element ${key} in CSS pixels.`)),
  ]),
  example:
    "SELECT text, attributes FROM cloudflare_services.browser.scrape('https://example.com', 'a') ORDER BY element_index",
  execute: async (client, input, options) => {
    const body = browserBody(input.source ?? "", options);
    if ("elements" in body) throw new Error("options_json cannot override elements; use selector");
    return {
      rows: scrapeRows(
        await client.result(path(client, options, "scrape"), {
          method: "POST",
          json: { ...body, elements: [{ selector: input.selector }] },
          retry: "never",
        }),
      ),
    };
  },
});

const extractJson = remoteRows({
  service: "browser",
  name: "extract_json",
  title: "Extract Structured Page Data",
  docsUrl: `${DOCS}json-endpoint/`,
  description:
    "Use Browser Run and Workers AI to extract JSON from each rendered source using a prompt. Set response_format in options_json to constrain the shape. NULL inputs produce no rows.",
  input: { source: "URL or HTML source.", prompt: "Instructions describing the fields to extract." },
  options: SOURCE_OPTIONS,
  schema: schema([column("data", utf8(), "Extracted data serialized as JSON.", false)]),
  example:
    "SELECT data::JSON ->> 'title' AS title FROM cloudflare_services.browser.extract_json('https://example.com', 'Extract the title')",
  execute: async (client, input, options) => {
    const body = browserBody(input.source ?? "", options);
    if ("prompt" in body) throw new Error("options_json cannot override prompt");
    return {
      rows: [
        {
          data: jsonString(
            await client.result(path(client, options, "json"), {
              method: "POST",
              json: { ...body, prompt: input.prompt },
              retry: "never",
            }),
          ),
        },
      ],
    };
  },
});

function binaryCapture(name: "screenshot" | "pdf") {
  return remoteRows({
    service: "browser",
    name,
    title: name === "pdf" ? "Render Page PDF" : "Capture Page Screenshot",
    docsUrl: `${DOCS}${name}-endpoint/`,
    description: `Render each source and return its ${name} as a \`BLOB\`. Configure ${name}Options in options_json. NULL sources produce no row; paid calls are not retried.`,
    input: { source: "URL or HTML source." },
    options: SOURCE_OPTIONS,
    schema: schema([column("data", binary(), `Rendered ${name} bytes.`, false)]),
    example: `SELECT octet_length(data) AS bytes FROM cloudflare_services.browser.${name}('https://example.com')`,
    execute: async (client, input, options) => ({
      rows: [
        {
          data: bytes(
            await client.request(path(client, options, name), {
              method: "POST",
              json: browserBody(input.source ?? "", options),
              response: "bytes",
              retry: "never",
            }),
          ),
        },
      ],
    }),
  });
}

export function snapshotRow(value: unknown): ResultRow {
  const result = asObject(value);
  return {
    html: optionalString(result.content, "snapshot content"),
    markdown: optionalString(result.markdown, "snapshot Markdown"),
    screenshot: base64Bytes(result.screenshot, "snapshot screenshot"),
    pdf: base64Bytes(result.pdf, "snapshot PDF"),
    links: result.links == null ? null : jsonString(asArray(result.links)),
    accessibility_tree: result.accessibilityTree == null ? null : jsonString(result.accessibilityTree),
    data: result.json == null ? null : jsonString(result.json),
    scrape: result.scrape == null ? null : jsonString(result.scrape),
  };
}

const snapshot = remoteRows({
  service: "browser",
  name: "snapshot",
  title: "Capture Multiple Page Formats",
  docsUrl: `${DOCS}snapshot/`,
  description:
    "Capture multiple page representations in one browser request. options_json.formats defaults to content and screenshot; omitted representations return NULL.",
  input: { source: "URL or HTML source." },
  options: SOURCE_OPTIONS,
  schema: schema([
    column("html", utf8(), "Rendered HTML if requested."),
    column("markdown", utf8(), "Markdown if requested."),
    column("screenshot", binary(), "Decoded screenshot bytes if requested."),
    column("pdf", binary(), "Decoded PDF bytes if requested."),
    column("links", utf8(), "JSON link array if requested."),
    column("accessibility_tree", utf8(), "JSON accessibility tree if requested."),
    column("data", utf8(), "AI-extracted JSON if requested."),
    column("scrape", utf8(), "JSON CSS extraction results if requested."),
  ]),
  example:
    "SELECT length(html) AS html_size, octet_length(screenshot) AS screenshot_bytes FROM cloudflare_services.browser.snapshot('https://example.com')",
  execute: async (client, input, options) => {
    const body = browserBody(input.source ?? "", options);
    if (body.formats !== undefined) {
      const formats = asArray(body.formats);
      const allowed = ["content", "screenshot", "markdown", "accessibilityTree", "pdf", "links", "scrape", "json"];
      if (
        new Set(formats).size < 2 ||
        formats.some((format) => typeof format !== "string" || !allowed.includes(format))
      )
        throw new Error("snapshot formats must contain at least two distinct supported formats");
    }
    return {
      rows: [
        snapshotRow(
          await client.result(path(client, options, "snapshot"), { method: "POST", json: body, retry: "never" }),
        ),
      ],
    };
  },
});

export function crawlBody(url: string, optionsJson: string): Record<string, unknown> {
  const body = browserBody(url, { source_type: "url", options_json: optionsJson });
  for (const key of ["limit", "depth"] as const) {
    if (body[key] !== undefined) {
      const value = safeInteger(body[key], key);
      if (value < (key === "limit" ? 1 : 0) || value > 100_000) throw new Error(`${key} is outside the crawl range`);
    }
  }
  if (
    body.formats !== undefined &&
    asArray(body.formats).some((format) => !["html", "markdown", "json"].includes(String(format)))
  )
    throw new Error("crawl formats must be html, markdown, or json");
  return body;
}

const crawlStart = remoteAction({
  service: "browser",
  name: "crawl_start",
  title: "Start Website Crawl",
  docsUrl: `${DOCS}crawl-endpoint/`,
  description:
    "Start a paid asynchronous website crawl and return its job ID immediately. This explicit action is not automatically retried; retain the ID for status and results.",
  input: { url: "HTTP or HTTPS URL where the crawl starts." },
  options: COMMON,
  schema: schema([column("job_id", utf8(), "Persistent Cloudflare crawl identifier.", false)]),
  example:
    'SELECT job_id FROM cloudflare_services.browser.crawl_start(\'https://example.com\', options_json := \'{"limit":10,"formats":["markdown"]}\')',
  execute: async (client, input, options) => ({
    rows: [
      {
        job_id: requiredString(
          await client.result(path(client, options, "crawl"), {
            method: "POST",
            json: crawlBody(input.url ?? "", optionString(options, "options_json")),
            retry: "never",
          }),
          "crawl job ID",
        ),
      },
    ],
  }),
});

const CRAWL_READ_OPTIONS = {
  account_id: COMMON.account_id,
  page_size: {
    type: int64(),
    default: 100n,
    description: "Maximum records fetched per page, between 1 and 1000.",
    constraint: { ge: 1, le: 1000 },
  },
  status_filter: {
    type: utf8(),
    default: "",
    description: "Optional URL status: queued, completed, disallowed, skipped, errored, or cancelled.",
    constraint: { choices: ["", "queued", "completed", "disallowed", "skipped", "errored", "cancelled"] },
  },
};

export function crawlPage(value: unknown): { rows: ResultRow[]; cursor: string | null } {
  const result = asObject(value);
  const jobId = requiredString(result.id, "crawl ID");
  const jobStatus = requiredString(result.status, "crawl job status");
  if (jobStatus === "running")
    throw new Error("Crawl is still running; use crawl_status and read crawl_pages after it reaches a terminal state");
  return {
    rows: asArray(result.records).map((raw) => {
      const record = asObject(raw);
      const metadata = record.metadata == null ? {} : asObject(record.metadata);
      return {
        job_id: jobId,
        job_status: jobStatus,
        url: requiredString(record.url, "crawl URL"),
        status: requiredString(record.status, "crawl URL status"),
        outcome: optionalString(record.outcome, "crawl outcome"),
        html: optionalString(record.html, "crawl HTML"),
        markdown: optionalString(record.markdown, "crawl Markdown"),
        data: record.json == null ? null : jsonString(record.json),
        title: optionalString(metadata.title, "page title"),
        http_status: metadata.status == null ? null : BigInt(safeInteger(metadata.status, "HTTP status")),
        metadata: jsonString(metadata),
      };
    }),
    cursor: cursorString(result.cursor),
  };
}

const crawlPages = remoteRows({
  service: "browser",
  name: "crawl_pages",
  title: "Read Website Crawl Pages",
  docsUrl: `${DOCS}crawl-endpoint/`,
  description:
    "Stream all pages of a terminal crawl, including failed and disallowed URLs. Running jobs fail explicitly to avoid silently incomplete scans. NULL IDs produce no rows.",
  input: { job_id: "Crawl ID previously returned by crawl_start." },
  options: CRAWL_READ_OPTIONS,
  schema: schema([
    column("job_id", utf8(), "Crawl job identifier.", false),
    column("job_status", utf8(), "Terminal status of the complete crawl.", false),
    column("url", utf8(), "Crawled or discovered URL.", false),
    column("status", utf8(), "Individual URL status.", false),
    column("outcome", utf8(), "Processing outcome, when available."),
    column("html", utf8(), "HTML when captured."),
    column("markdown", utf8(), "Markdown when captured."),
    column("data", utf8(), "AI-extracted JSON when captured."),
    column("title", utf8(), "Page title."),
    column("http_status", int64(), "Origin HTTP status."),
    column("metadata", utf8(), "Additional metadata as JSON.", false),
  ]),
  example:
    "SELECT status, count(*) AS pages FROM cloudflare_services.browser.crawl_pages('job-id') GROUP BY status ORDER BY status",
  execute: async (client, input, options, cursor) => {
    const status = optionString(options, "status_filter");
    if (status && !["queued", "completed", "disallowed", "skipped", "errored", "cancelled"].includes(status))
      throw new Error("Invalid status_filter");
    return crawlPage(
      await client.result(path(client, options, "crawl", input.job_id ?? ""), {
        query: {
          limit: optionInteger(options, "page_size", 1, 1000),
          cursor: cursor ?? undefined,
          status: status || undefined,
        },
        retry: "safe",
      }),
    );
  },
});

const crawlStatus = remoteRows({
  service: "browser",
  name: "crawl_status",
  title: "Inspect Crawl Progress",
  docsUrl: `${DOCS}crawl-endpoint/`,
  description:
    "Fetch a crawl's current status and counters without waiting or downloading all pages. NULL job IDs produce no rows.",
  input: { job_id: "Cloudflare crawl job ID." },
  options: { account_id: COMMON.account_id },
  schema: schema([
    column("job_id", utf8(), "Crawl identifier.", false),
    column("status", utf8(), "Current crawl state.", false),
    column("total", int64(), "Total discovered URLs."),
    column("finished", int64(), "Number of URLs processed."),
    column("browser_seconds", float64(), "Billable browser time reported by the service."),
    column("robots", utf8(), "JSON robots.txt diagnostics."),
  ]),
  example: "SELECT status, finished, total FROM cloudflare_services.browser.crawl_status('job-id')",
  execute: async (client, input, options) => {
    const result = asObject(
      await client.result(path(client, options, "crawl", input.job_id ?? ""), { query: { limit: 1 }, retry: "safe" }),
    );
    return {
      rows: [
        {
          job_id: requiredString(result.id, "crawl ID"),
          status: requiredString(result.status, "crawl status"),
          total: result.total == null ? null : BigInt(safeInteger(result.total, "total")),
          finished: result.finished == null ? null : BigInt(safeInteger(result.finished, "finished")),
          browser_seconds: optionalNumber(result.browserSecondsUsed, "browserSecondsUsed"),
          robots: result.robots == null ? null : jsonString(result.robots),
        },
      ],
    };
  },
});

const crawlCancel = remoteAction({
  service: "browser",
  name: "crawl_cancel",
  title: "Cancel Website Crawl",
  docsUrl: `${DOCS}crawl-endpoint/`,
  description:
    "Explicitly cancel a running crawl. Returns an acknowledgment; this mutation is never automatically retried.",
  input: { job_id: "Cloudflare crawl job ID to cancel." },
  options: { account_id: COMMON.account_id },
  schema: schema([
    column("job_id", utf8(), "Crawl ID submitted for cancellation.", false),
    column("operation", utf8(), "Acknowledged operation.", false),
  ]),
  example: "SELECT job_id, operation FROM cloudflare_services.browser.crawl_cancel('job-id')",
  execute: async (client, input, options) => {
    await client.request(path(client, options, "crawl", input.job_id ?? ""), { method: "DELETE", retry: "never" });
    return { rows: [{ job_id: input.job_id, operation: "cancel_requested" }] };
  },
});

export const BROWSER_FUNCTIONS = [
  content,
  markdown,
  links,
  scrape,
  extractJson,
  binaryCapture("screenshot"),
  binaryCapture("pdf"),
  snapshot,
  crawlStart,
  crawlStatus,
  crawlPages,
  crawlCancel,
];
