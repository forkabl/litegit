import { ObjectReadError } from "../git/object-reader";
import { OID } from "../git/types";
import {
  invalidObject,
  missing,
  READ_LIMITS,
  type ReadContext,
  tooLarge,
} from "./common";
import type { CommitIdentity, ReadCommit, ReadTree, TreeEntry } from "./types";

const utf8 = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const pathUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function identity(value: string): CommitIdentity {
  const match = /^(.*) <(.*)> (-?\d+) ([+-]\d{4})$/.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[3]))) return invalidObject();
  return {
    name: match[1] ?? "",
    email: match[2] ?? "",
    time: Number(match[3]),
    tz: match[4] ?? "+0000",
  };
}
export function parseCommit(oid: string, bytes: Uint8Array): ReadCommit {
  let tree: string | undefined,
    author: CommitIdentity | undefined,
    committer: CommitIdentity | undefined,
    encoding: string | undefined;
  const parents: string[] = [];
  let position = 0,
    lines = 0;
  while (position < bytes.length) {
    if (++lines > 65536) tooLarge("max_commit_headers");
    const end = bytes.indexOf(10, position);
    const stop = end < 0 ? bytes.length : end;
    const line = bytes.subarray(position, stop);
    position = end < 0 ? bytes.length : end + 1;
    if (!line.length) break;
    if (line[0] === 32) continue;
    const space = line.indexOf(32);
    if (space < 0) continue;
    const name = utf8.decode(line.subarray(0, Math.min(space, 32)));
    if (!["tree", "parent", "author", "committer", "encoding"].includes(name))
      continue;
    const value = utf8.decode(line.subarray(space + 1));
    if (name === "tree") {
      if (tree || !OID.test(value)) invalidObject();
      tree = value;
    } else if (name === "parent") {
      if (!OID.test(value)) invalidObject();
      parents.push(value);
    } else if (name === "author") {
      if (author) invalidObject();
      author = identity(value);
    } else if (name === "committer") {
      if (committer) invalidObject();
      committer = identity(value);
    } else encoding = value;
  }
  if (!tree || !author || !committer) return invalidObject();
  return {
    oid,
    tree,
    parents,
    author,
    committer,
    message: utf8.decode(bytes.subarray(position)),
    ...(encoding !== undefined ? { message_encoding: encoding } : {}),
  };
}
export async function commit(context: ReadContext, oid: string) {
  const object = await context.object(oid);
  if (object.type !== "commit") return missing("Object is not a commit");
  return parseCommit(oid, object.bytes);
}
type Item = Omit<TreeEntry, "path">;
function* entries(bytes: Uint8Array): Generator<Item> {
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset),
      zero = bytes.indexOf(0, space + 1);
    if (space < 0 || zero < 0 || zero + 21 > bytes.length) invalidObject();
    const mode = utf8.decode(bytes.subarray(offset, space)).padStart(6, "0");
    const type =
      mode === "040000"
        ? "tree"
        : mode === "160000"
          ? "commit"
          : mode === "120000"
            ? "symlink"
            : ["100644", "100755"].includes(mode)
              ? "blob"
              : null;
    let name: string;
    try {
      name = pathUtf8.decode(bytes.subarray(space + 1, zero));
    } catch {
      throw new ObjectReadError("InvalidPath", "Tree paths must be UTF-8");
    }
    if (!type || !name || name === "." || name === ".." || name.includes("/"))
      invalidObject();
    const oid = [...bytes.subarray(zero + 1, zero + 21)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    yield { name, mode, type, oid };
    offset = zero + 21;
  }
}
async function treeBytes(context: ReadContext, oid: string) {
  const object = await context.object(oid);
  if (object.type !== "tree") return invalidObject();
  return object.bytes;
}
export async function tree(
  context: ReadContext,
  resolved: string,
  path: string,
  recursive: boolean,
): Promise<ReadTree> {
  let oid = (await commit(context, resolved)).tree;
  for (const component of path ? path.split("/") : []) {
    const bytes = await treeBytes(context, oid);
    let found: Item | undefined;
    for (const entry of entries(bytes))
      if (entry.name === component) {
        found = entry;
        break;
      }
    if (found?.type !== "tree") return missing("Directory not found");
    oid = found.oid;
  }
  const initial = await treeBytes(context, oid);
  type Frame = { items: Generator<Item>; prefix: string; bytes: number };
  const stack: Frame[] = [
    { items: entries(initial), prefix: path, bytes: initial.length },
  ];
  let retained = initial.length,
    pathBytes = 0;
  const result: TreeEntry[] = [];
  let truncated = false;
  while (stack.length) {
    context.check();
    const frame = stack.at(-1);
    if (!frame) break;
    const next = frame.items.next();
    if (next.done) {
      retained -= frame.bytes;
      stack.pop();
      continue;
    }
    if (result.length === READ_LIMITS.max_tree_entries) {
      truncated = true;
      break;
    }
    const entry: TreeEntry = {
      ...next.value,
      path: frame.prefix
        ? `${frame.prefix}/${next.value.name}`
        : next.value.name,
    };
    pathBytes += new TextEncoder().encode(entry.path).length;
    if (pathBytes > READ_LIMITS.max_response_bytes / 2)
      tooLarge("max_response_bytes");
    result.push(entry);
    if (recursive && entry.type === "tree") {
      const bytes = await treeBytes(context, entry.oid);
      retained += bytes.length;
      if (retained > READ_LIMITS.max_tree_bytes) tooLarge("max_tree_bytes");
      stack.push({
        items: entries(bytes),
        prefix: entry.path,
        bytes: bytes.length,
      });
    }
  }
  // Avoid retaining blob payloads or reading a repeated blob for each path.
  const blobs = [
    ...new Set(
      result
        .filter((e) => e.type === "blob" || e.type === "symlink")
        .map((e) => e.oid),
    ),
  ];
  const sizes = new Map<string, number>();
  for (let i = 0; i < blobs.length; i += 128) {
    for (const [oid, size] of await context.store.sizes(
      blobs.slice(i, i + 128),
      context.account,
    ))
      sizes.set(oid, size);
  }
  for (const entry of result) {
    if (entry.type !== "blob" && entry.type !== "symlink") continue;
    const size = sizes.get(entry.oid);
    if (size === undefined) invalidObject();
    entry.size = size;
  }
  return { resolved, path, entries: result, truncated };
}
