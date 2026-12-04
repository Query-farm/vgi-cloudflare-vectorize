import { type CloudflareClient, segment } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { bool } from "../types.ts";
import { binary, int64, list, schema, utf8 } from "../vgi.ts";
import { array, integer, nextCursor, object, optionalText, storageTable, text } from "./storage_helpers.ts";

const DOC = "https://developers.cloudflare.com/artifacts/api/rest-api/";
interface NamespaceArgs {
  account_id: string;
  namespace: string;
}
interface RepoArgs extends NamespaceArgs {
  repo: string;
}
const repoArgs = { namespace: utf8(), repo: utf8() };
const repoDocs = {
  namespace: "Artifacts namespace, for example default.",
  repo: "Repository name within the namespace.",
};
function namespacePath(client: CloudflareClient, args: NamespaceArgs): string {
  return `/accounts/${segment(client.accountId(args.account_id))}/artifacts/namespaces/${segment(text(args.namespace, "namespace"))}`;
}
function repoPath(client: CloudflareClient, args: RepoArgs): string {
  return `${namespacePath(client, args)}/repos/${segment(text(args.repo, "repo"))}`;
}
export function gitHash(value: unknown): string {
  const hash = text(value, "Git object hash");
  if (!/^[a-f0-9]{40}$/.test(hash)) throw new Error("Git object hash must contain 40 lowercase hexadecimal characters");
  return hash;
}

export const repositories = storageTable<NamespaceArgs & { page_size: bigint }>({
  service: "artifacts",
  name: "repositories",
  docsUrl: DOC,
  description:
    "Stream repository metadata in an Artifacts namespace using cursor pagination. Repository access tokens are never returned.",
  args: { namespace: utf8(), page_size: int64() },
  defaults: { page_size: 100 },
  argDocs: { namespace: repoDocs.namespace, page_size: "Repositories requested per API page, 1–100." },
  constraints: { page_size: { ge: 1, le: 100 } },
  outputSchema: schema([
    column("id", utf8(), "Repository identifier.", false),
    column("name", utf8(), "Repository name.", false),
    column("description", utf8(), "Repository description."),
    column("default_branch", utf8(), "Default branch name."),
    column("created_at", utf8(), "ISO-8601 creation time."),
    column("updated_at", utf8(), "ISO-8601 update time."),
    column("last_push_at", utf8(), "ISO-8601 last push time."),
    column("read_only", bool(), "Whether the repository is read-only."),
    column("source", utf8(), "Source repository reference."),
  ]),
  examples: [
    {
      sql: "SELECT name, last_push_at FROM cloudflare_services.artifacts.repositories('default') ORDER BY name",
      description: "Find versioned projects in the default namespace.",
    },
  ],
  run: async (client, args, state) => {
    const response = object(
      await client.request(`${namespacePath(client, args)}/repos`, {
        query: { limit: Number(args.page_size), cursor: state.cursor || undefined },
      }),
    );
    const rows = array(response.result, "repositories").map((v) => {
      const row = object(v, "repository");
      if (row.read_only !== undefined && row.read_only !== null && typeof row.read_only !== "boolean")
        throw new Error("read_only must be a boolean");
      return {
        id: text(row.id, "repository id"),
        name: text(row.name, "repository name"),
        description: optionalText(row.description, "description"),
        default_branch: optionalText(row.default_branch, "default_branch"),
        created_at: optionalText(row.created_at, "created_at"),
        updated_at: optionalText(row.updated_at, "updated_at"),
        last_push_at: optionalText(row.last_push_at, "last_push_at"),
        read_only: row.read_only ?? null,
        source: optionalText(row.source, "source"),
      };
    });
    return { rows, more: nextCursor(state, object(response.result_info, "result_info").cursor) };
  },
});

export const COMMIT_SCHEMA = schema([
  column("hash", utf8(), "Immutable commit SHA-1.", false),
  column("tree_hash", utf8(), "Root tree SHA-1.", false),
  column("message", utf8(), "Commit message.", false),
  column("author_name", utf8(), "Author display name.", false),
  column("author_email", utf8(), "Author email.", false),
  column("committer_name", utf8(), "Committer display name.", false),
  column("committer_email", utf8(), "Committer email.", false),
  column("authored_at", int64(), "Author timestamp exactly as returned in the API authoredAt field.", false),
  column("committed_at", int64(), "Committer timestamp exactly as returned in the API committedAt field.", false),
  column("parents", list(utf8()), "Parent commit SHA-1 hashes.", false),
]);

export function commitRow(value: unknown): Record<string, unknown> {
  const row = object(value, "commit");
  const author = object(row.author, "author");
  const committer = object(row.committer, "committer");
  return {
    hash: gitHash(row.hash),
    tree_hash: gitHash(row.treeHash),
    message: text(row.message, "commit message", true),
    author_name: text(author.name, "author name", true),
    author_email: text(author.email, "author email", true),
    committer_name: text(committer.name, "committer name", true),
    committer_email: text(committer.email, "committer email", true),
    authored_at: BigInt(integer(row.authoredAt, "authoredAt", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)),
    committed_at: BigInt(integer(row.committedAt, "committedAt", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)),
    parents: array(row.parents, "parents").map(gitHash),
  };
}

export const history = storageTable<RepoArgs & { ref: string; page_size: bigint }>({
  service: "artifacts",
  name: "history",
  docsUrl: DOC,
  description:
    "Stream first-parent commit history backwards from a branch, tag, or commit. After the first page, pin pagination to the first commit hash so concurrent pushes do not shift offsets.",
  args: { ...repoArgs, ref: utf8(), page_size: int64() },
  defaults: { ref: "HEAD", page_size: 100 },
  argDocs: {
    ...repoDocs,
    ref: "User-supplied Git revision expression from which to traverse history.",
    page_size: "Commits per API page, 1–1000.",
  },
  constraints: { page_size: { ge: 1, le: 1000 } },
  outputSchema: COMMIT_SCHEMA,
  examples: [
    {
      sql: "SELECT author_email, count(*) AS commits FROM cloudflare_services.artifacts.history('default', 'agent-session', ref := 'main') GROUP BY author_email ORDER BY commits DESC",
      description: "Count commits by author across a versioned session.",
    },
  ],
  run: async (client, args, state) => {
    const values = array(
      await client.result(`${repoPath(client, args)}/log`, {
        query: { ref: state.cursor || text(args.ref, "ref"), limit: Number(args.page_size), offset: state.offset },
      }),
      "commits",
    );
    const rows = values.map(commitRow);
    if (!state.cursor && rows.length) state.cursor = text(rows[0]?.hash, "first commit hash");
    state.offset += rows.length;
    return { rows, more: rows.length === Number(args.page_size) };
  },
});

export const commit = storageTable<RepoArgs & { commit_hash: string }>({
  service: "artifacts",
  name: "commit",
  docsUrl: DOC,
  description: "Read one immutable Git commit with parent hashes, author, committer, timestamps, and message.",
  args: { ...repoArgs, commit_hash: utf8() },
  argDocs: { ...repoDocs, commit_hash: "40-character lowercase hexadecimal commit SHA-1." },
  constraints: { commit_hash: { pattern: "^[a-f0-9]{40}$" } },
  outputSchema: COMMIT_SCHEMA,
  examples: [
    {
      sql: "SELECT message, parents FROM cloudflare_services.artifacts.commit('default', 'agent-session', '0123456789abcdef0123456789abcdef01234567')",
      description: "Inspect one versioned change.",
    },
  ],
  run: async (client, args) => ({
    rows: [commitRow(await client.result(`${repoPath(client, args)}/commit/${gitHash(args.commit_hash)}`))],
  }),
});

export const tree = storageTable<RepoArgs & { tree_hash: string }>({
  service: "artifacts",
  name: "tree",
  docsUrl: DOC,
  description:
    "Read the immediate entries of an immutable Git tree or a commit's root tree, preserving Git object types and modes.",
  args: { ...repoArgs, tree_hash: utf8() },
  argDocs: {
    ...repoDocs,
    tree_hash: "40-character lowercase tree or commit SHA-1. This function returns one directory level.",
  },
  constraints: { tree_hash: { pattern: "^[a-f0-9]{40}$" } },
  outputSchema: schema([
    column("name", utf8(), "Entry filename relative to this tree.", false),
    column("hash", utf8(), "Entry's immutable object SHA-1.", false),
    column("mode", utf8(), "Git mode, preserving executable and symlink bits.", false),
    column("type", utf8(), "Git object kind: tree, blob, symlink, gitlink, or exec.", false),
  ]),
  examples: [
    {
      sql: "SELECT name, type, hash FROM cloudflare_services.artifacts.tree('default', 'agent-session', '0123456789abcdef0123456789abcdef01234567') ORDER BY name",
      description: "Inspect a versioned directory.",
    },
  ],
  run: async (client, args) => ({
    rows: array(await client.result(`${repoPath(client, args)}/tree/${gitHash(args.tree_hash)}`), "tree entries").map(
      (v) => {
        const row = object(v, "tree entry");
        return {
          name: text(row.name, "entry name"),
          hash: gitHash(row.hash),
          mode: text(row.mode, "entry mode"),
          type: text(row.type, "entry type"),
        };
      },
    ),
  }),
});

export const file = storageTable<RepoArgs & { file_path: string; ref: string }>({
  service: "artifacts",
  name: "file",
  docsUrl: DOC,
  description:
    "Read a file's exact bytes at a branch, tag, or commit. Use a commit hash for repeatable versioned reads. Missing files raise Cloudflare's HTTP error.",
  args: { ...repoArgs, file_path: utf8(), ref: utf8() },
  defaults: { ref: "HEAD" },
  argDocs: {
    ...repoDocs,
    file_path: "Repository-relative file path, passed as an encoded query parameter.",
    ref: "User-supplied Git revision expression at which to read the file.",
  },
  outputSchema: schema([
    column("path", utf8(), "Requested repository-relative path.", false),
    column("ref", utf8(), "Requested Git reference.", false),
    column("content", binary(), "Unmodified file content, including non-UTF8 bytes.", false),
  ]),
  examples: [
    {
      sql: "SELECT path, octet_length(content) AS bytes FROM cloudflare_services.artifacts.file('default', 'agent-session', 'README.md', ref := 'main')",
      description: "Inspect the size of a versioned document.",
    },
  ],
  run: async (client, args) => {
    const filePath = text(args.file_path, "file_path");
    const ref = text(args.ref, "ref");
    const content = await client.request(`${repoPath(client, args)}/file`, {
      response: "bytes",
      query: { path: filePath, ref },
    });
    if (!(content instanceof Uint8Array)) throw new Error("Expected binary Artifacts file content");
    return { rows: [{ path: filePath, ref, content }] };
  },
});

export const blob = storageTable<RepoArgs & { blob_hash: string }>({
  service: "artifacts",
  name: "blob",
  docsUrl: DOC,
  description:
    "Read the exact bytes of an immutable Git blob by SHA-1; no text decoding or JSON interpretation is applied.",
  args: { ...repoArgs, blob_hash: utf8() },
  argDocs: { ...repoDocs, blob_hash: "40-character lowercase hexadecimal blob SHA-1." },
  constraints: { blob_hash: { pattern: "^[a-f0-9]{40}$" } },
  outputSchema: schema([
    column("hash", utf8(), "Blob SHA-1.", false),
    column("content", binary(), "Unmodified blob bytes.", false),
  ]),
  examples: [
    {
      sql: "SELECT hash, octet_length(content) AS bytes FROM cloudflare_services.artifacts.blob('default', 'agent-session', '0123456789abcdef0123456789abcdef01234567')",
      description: "Read an immutable stored artifact.",
    },
  ],
  run: async (client, args) => {
    const hash = gitHash(args.blob_hash);
    const content = await client.request(`${repoPath(client, args)}/blob/${hash}`, { response: "bytes" });
    if (!(content instanceof Uint8Array)) throw new Error("Expected binary Artifacts blob content");
    return { rows: [{ hash, content }] };
  },
});

export const ARTIFACTS_FUNCTIONS = [repositories, history, commit, tree, file, blob];
