# Browser Run, Workers AI, AI Search, and Agent Memory

The `browser`, `ai`, `ai_search`, and `agent_memory` schemas expose Cloudflare's hosted application APIs. These are paid remote operations where applicable. They do not run a browser or an AI model inside the VGI worker.

## Credentials and execution

Create a DuckDB secret after attaching the worker:

```sql
CREATE SECRET cloudflare_credentials (
    TYPE cloudflare_services,
    api_token 'YOUR_CLOUDFLARE_API_TOKEN',
    account_id 'YOUR_ACCOUNT_ID'
);
```

Every function also accepts `account_id := '...'` to override the secret's account. Use a token scoped to the intended account and services. Browser Run requires Browser Run Edit; Workers AI requires Workers AI permissions; current AI Search documentation specifies AI Search Edit and Run. Agent Memory requires its service permissions. Credentials are resolved through VGI secrets on every request and are never stored in cursor state.

Remote reads and inference accept ordinary SQL columns through lateral table functions. NULL input values produce no rows. Browser and inference calls run with at most four calls in flight per Arrow batch; the shared client also caps concurrency for the process. `ai.embed` sends up to 32 texts in one request and uses the response indexes to restore input association. Empty strings are valid embedding input. Other required text arguments must be nonempty.

```sql
SELECT pages.url, rendered.markdown
FROM pages,
LATERAL cloudflare_services.browser.markdown(pages.url) rendered;

SELECT documents.id, vectors.embedding
FROM documents,
LATERAL cloudflare_services.ai.embed(documents.body) vectors;
```

Mutations are explicit table functions with literal arguments, execute during scanning rather than binding, and are never automatically retried. They can have remote effects even if a later SQL operation fails. SQL rollback does not undo Cloudflare changes. Reexecuting a SQL statement issues another remote operation. Model inference and rendering also avoid automatic retries, preventing repeated paid work. Safe GETs and the read-only async AI result lookup use the bounded shared retry policy. All functions are marked volatile.

## Browser Run

| Function | Result |
| --- | --- |
| `content(source)` | Rendered HTML |
| `markdown(source)` | Rendered Markdown |
| `links(source)` | One row per extracted URL |
| `scrape(source, selector)` | Element text, HTML, attributes, dimensions, and index |
| `extract_json(source, prompt)` | Model-extracted JSON |
| `screenshot(source)`, `pdf(source)` | Binary image/PDF as a SQL BLOB |
| `snapshot(source)` | Multiple representations in one browser call; binary formats decoded from base64 |
| `crawl_start(url)` | A new asynchronous crawl job ID |
| `crawl_status(job_id)` | Current state, counters, and browser usage |
| `crawl_pages(job_id)` | All result pages from a terminal crawl, including failures |
| `crawl_cancel(job_id)` | Cancellation acknowledgement |

Single-page functions accept `source_type := 'html'` for HTML input, defaulting to a URL, plus `options_json` for documented Browser Run options such as viewport, navigation settings, cookies, screenshot/PDF options, and extraction schemas. Explicit arguments cannot be replaced through JSON. Requests use the current `/browser-run` API prefix.

```sql
SELECT text, attributes
FROM cloudflare_services.browser.scrape(
    'https://example.com', 'a',
    options_json := '{"gotoOptions":{"waitUntil":"networkidle0"}}'
);

SELECT job_id FROM cloudflare_services.browser.crawl_start(
    'https://example.com',
    options_json := '{"limit":10,"formats":["markdown"]}'
);
-- Retain the returned job ID; inspect status in a later statement.
SELECT status, finished, total
FROM cloudflare_services.browser.crawl_status('RETURNED_JOB_ID');
SELECT url, status, markdown
FROM cloudflare_services.browser.crawl_pages('RETURNED_JOB_ID', page_size := 100);
```

`crawl_pages` rejects running crawls to prevent an apparently complete scan of unfinished data. It accepts `status_filter` and preserves Cloudflare's failed, skipped, and disallowed rows. Cursor zero is valid. The worker streams one result page at a time, checks repeated cursors, and preserves parent-row association across continuation calls. Cloudflare's result retention window still applies. The shared HTTP response and timeout limits apply to each page, capture, and inference request.

Sources: [Browser Run quick actions](https://developers.cloudflare.com/browser-run/quick-actions/), [crawl contract](https://developers.cloudflare.com/browser-run/quick-actions/crawl-endpoint/), [snapshot formats](https://developers.cloudflare.com/browser-run/quick-actions/snapshot/), [JSON extraction](https://developers.cloudflare.com/browser-run/quick-actions/json-endpoint/).

## Workers AI

| Function | Result |
| --- | --- |
| `run(model, input_json)` | Arbitrary JSON-output model result |
| `run_binary(model, input_json)` | Raw bytes for models documented to return binary output |
| `complete(model, messages_json)` | Assistant choices, complete message JSON, finish reason, and token usage |
| `embed(text)` | Typed `DOUBLE[]` embedding, dimensions, and model |
| `rerank(query, documents_json)` | Scores with original document indexes |
| `batch_submit(model, requests_json)` | Async request ID and status |
| `batch_results(model, request_id)` | Pending status or individual results/errors with caller references |

`run` accepts model-specific JSON without claiming every model shares one input shape. Use `run` for models returning base64 inside JSON, and `run_binary` only for models returning raw image/audio bytes. `complete` supports additional nonstreaming OpenAI parameters through `options_json`; tool-call messages are returned intact and tools are not executed. `embed` has a named `model` parameter, defaulting to `@cf/baai/bge-base-en-v1.5`. Embedding counts, indexes, dimensions, and finite values are validated before emitting SQL rows.

```sql
SELECT content, total_tokens
FROM cloudflare_services.ai.complete(
    '@cf/meta/llama-3.1-8b-instruct',
    '[{"role":"user","content":"Explain a left join"}]',
    options_json := '{"max_tokens":128}'
);
SELECT document, score
FROM cloudflare_services.ai.rerank(
    'password reset', '["Open account settings","Weather forecast"]'
)
ORDER BY score DESC;
```

Only models supporting Cloudflare's async Batch API accept `batch_submit`. Keep its ID and model together. `batch_results` never resubmits or waits for the job; pending results have NULL response fields. Failed individual requests remain rows with `success = false` and error JSON. Response usage is batch-wide and repeated on each row, so do not sum it across result rows.

Sources: [REST inference](https://developers.cloudflare.com/workers-ai/get-started/rest-api/), [OpenAI compatibility](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/), [async Batch REST API](https://developers.cloudflare.com/workers-ai/features/batch-api/rest-api/), [reranker schema](https://developers.cloudflare.com/workers-ai/models/bge-reranker-base/).

## AI Search

`search(instance_id, query)` returns typed chunk text, scores, item metadata, source keys, media offsets, and scoring details. `search_messages(instance_id, messages_json)` accepts multimodal message arrays. `search_many(instance_ids_json, query)` searches an explicit collection of instances and retains the originating instance. `chat(instance_id, messages_json)` returns generated answers and complete retrieved chunks for citations.

All operations accept `namespace := 'default'` and `options_json` containing the `ai_search_options` object, including retrieval, filters, query rewriting, reranking, and cache settings. They use the namespace-scoped API, not legacy AutoRAG routes. Search responses use a Cloudflare envelope; chat completions use their documented wrapperless response. The connector does not silently convert errors into empty retrieval results.

```sql
SELECT text, item_key, score
FROM cloudflare_services.ai_search.search(
    'knowledge-base', 'How do I reset a password?',
    options_json := '{"retrieval":{"retrieval_type":"hybrid","max_num_results":5}}'
)
ORDER BY score DESC;
```

Sources: [search and chat REST contracts](https://developers.cloudflare.com/ai-search/api/search/rest-api/), [chat response schema](https://developers.cloudflare.com/api/resources/ai_search/subresources/namespaces/subresources/instances/methods/chat_completions/).

## Agent Memory

The first argument is the **namespace name**, not the generated namespace ID. The second argument is the application profile ID. Cloudflare creates profiles on their first write; namespace provisioning remains an administrative task.

| Function | Operation |
| --- | --- |
| `remember(namespace_name, profile_id, content)` | Store an explicit memory |
| `ingest(namespace_name, profile_id, messages_json)` | Extract memories from a conversation |
| `recall(namespace_name, profile_id, query)` | Synthesized answer and complete candidate references |
| `memories(namespace_name, profile_id)` | Cursor-paginated memory summaries |
| `memory(namespace_name, profile_id, memory_id)` | Full memory detail |
| `summary(namespace_name, profile_id)` | Generated memory summary |
| `forget(namespace_name, profile_id, memory_id)` | Delete one memory |
| `forget_session(namespace_name, profile_id, session_id)` | Delete a session's memories and messages |
| `forget_profile(namespace_name, profile_id)` | Mark an entire profile for deletion |

`remember`, `ingest`, and `summary` accept an optional named `session_id`. For summaries this scopes the API's Last Session section, not the complete summary. `memories` supports `session_id`, `memory_type`, and `page_size`. List responses intentionally return NULL for content; use `memory` when full content is needed. A recall with no matches remains one row with an empty answer and zero candidates. Deletion follows Cloudflare's lifecycle and cannot be undone through SQL transactions.

Source: [Agent Memory HTTP API](https://developers.cloudflare.com/agent-memory/api/http-api/).

## Verification and limits

The local fixture suite exercises all 32 functions through a real VGI-enabled SQL engine, including multirow lateral calls, NULLs, Arrow BLOB/list/boolean types, asynchronous handles, two-page continuation, reversed embedding indexes, omitted fields, wrapperless responses, and paid mutations that fail without replay. Unit tests cover malformed inputs/responses, binary decoding, cursor zero, correlation errors, and concurrency bounds. These checks use documented response shapes and do not establish live account entitlement, model availability, latency, or billing behavior; no paid live API call is part of the suite.
