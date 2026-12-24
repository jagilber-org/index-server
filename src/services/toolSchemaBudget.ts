/**
 * Publish-time compaction of the two largest core tool schemas (#687).
 *
 * Measured before this module (specs/internal/design_687_tools_list_budget.md §1): the
 * default (core) tools/list payload was 50,894 chars, 70% of it two copies of
 * the same 78-property `fields` schema. Every agent session paid that before
 * its first call.
 *
 * What changes, and why it does not change what the server accepts:
 *  - `index_search.fields` is published as a compact open object whose
 *    description lists the accepted key names once ({@link compactSearchFieldsSchema}).
 *    The real gate for keys and values is compileInstructionFieldFilter
 *    (src/services/instructionFieldFilters.ts), which rejects unknown keys and
 *    bad values in every validator mode.
 *  - `index_dispatch` param descriptions are cut to a curated set
 *    ({@link CURATED_DISPATCH_PARAM_DOCS}); types, enums and constraints stay.
 *    index_dispatch is self-validating (src/server/toolInvocationGuard.ts), so
 *    its published schema is advisory text only. The removed descriptions are
 *    returned verbatim by index_dispatch action="capabilities" (actionParams).
 *
 * Shape decision: the approved design chose a `propertyNames` enum (option Bn).
 * `propertyNames` is dropped or unsupported by several function-calling
 * converters (Gemini, Codex, VS Code for gpt-4*; see the #687 discussion), so
 * this publishes the design's documented fallback, option B: an open object
 * with the key list in the description.
 */

type JsonObject = Record<string, unknown>;

/** One tools/list entry as a client receives it. */
export interface ToolsListEntry { name: string; description: string; inputSchema: Record<string, unknown> }

/**
 * The tools/list wire projection: name, description and inputSchema per tool.
 * sdkServer's tools/list handler and the #687 budget spec both use it, so the
 * budget measures exactly what is served (design §7).
 *
 * @param entries - Tool registry entries, normally getToolRegistry() with no filter
 * @returns The `tools` array of a tools/list result
 */
export function toToolsListPayload(entries: ReadonlyArray<{ name: string; description: string; inputSchema: object }>): ToolsListEntry[] {
  return entries.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: inputSchema as Record<string, unknown> }));
}

/**
 * The index_dispatch params whose meaning is destructive or not inferable from
 * name, type and enum. Each keeps exactly one sentence of at most 80 chars
 * (Morpheus amendment, design §4.1). Every other dispatch param description is
 * stripped from the published schema.
 */
export const CURATED_DISPATCH_PARAM_DOCS: Readonly<Record<string, string>> = Object.freeze({
  mode: 'remove: "purge" deletes, "archive" keeps. Also the search or import mode.',
  purge: 'Remove action: true deletes the entry and its history instead of archiving.',
  reason: 'archive: taxonomy value (see capabilities). restoreRevision: text, <=500 chars.',
  force: 'Required to remove more than INDEX_SERVER_MAX_BULK_DELETE entries at once.',
  dryRun: 'Preview what remove or patch would do, without writing anything.',
  missingOk: 'Remove action: do not fail when an id does not exist.',
  overwrite: 'Add action: replace an existing entry that has the same id.',
  expectedSourceHash: 'Patch action: refuse the write unless the stored sourceHash matches.',
  op: 'Patch op: splice, append, prepend, replace, or metadata (body untouched).',
  find: 'Patch replace: literal substring to find. Never treated as a regex.',
  replaceWith: 'Patch replace: replacement text. Defaults to empty, deleting the match.',
  replaceAll: 'Patch replace: replace every occurrence, not only the first.',
  bodyOffset: 'Start offset in UTF-16 code units, for get paging and patch splice.',
  bodyLength: 'Patch splice: code units to remove at bodyOffset. Default 0 only inserts.',
  restoreMode: 'Restore action: "reject" (default) refuses collisions; "overwrite" replaces.',
  includeArchived: 'Read actions: also return archived entries. Exclusive with onlyArchived.',
  onlyArchived: 'Read actions: return only archived entries. Exclusive with includeArchived.',
  limit: 'Maximum results. On list, 0 returns every entry. Default page size is 50.',
});

/**
 * Compact published form of `index_search.fields` (design option B).
 *
 * @param fullSchema - The full predicate schema from buildInstructionSearchFieldsSchema()
 * @returns An open object schema whose description names every accepted key
 */
export function compactSearchFieldsSchema(fullSchema: JsonObject): JsonObject {
  const keys = Object.keys((fullSchema.properties as JsonObject | undefined) ?? {});
  return {
    type: 'object',
    minProperties: 1,
    additionalProperties: true,
    description: `Structural predicates over canonical instruction fields. Keys: ${keys.join(', ')}. Canonical fields take a value or an array (OR; contains-any for array fields). *Min/*Max take numbers, *After/*Before take ISO date-times. Unknown keys are rejected server-side. Full schema: index_dispatch action=capabilities (searchFields).`,
  };
}

function walkDescriptions(node: unknown, pathPrefix: string, visit: (path: string, owner: JsonObject) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach(item => walkDescriptions(item, pathPrefix, visit));
    return;
  }
  const obj = node as JsonObject;
  if (typeof obj.description === 'string') visit(pathPrefix, obj);
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'description') continue;
    // Name nested object properties by their property path (entry.body);
    // other schema keywords (anyOf, items, ...) keep the parent's path.
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [prop, sub] of Object.entries(value as JsonObject)) walkDescriptions(sub, `${pathPrefix}.${prop}`, visit);
    } else {
      walkDescriptions(value, pathPrefix, visit);
    }
  }
}

/**
 * Collect every param description in a full index_dispatch input schema,
 * keyed by property path (`q`, `entry.body`). This is what action
 * "capabilities" returns as `actionParams`, so nothing stripped from the
 * published schema is lost.
 *
 * @param fullSchema - index_dispatch inputSchema before compaction
 * @returns Map of property path to its original description
 */
export function collectDispatchParamDocs(fullSchema: JsonObject): Record<string, string> {
  const docs: Record<string, string> = {};
  const props = (fullSchema.properties as JsonObject | undefined) ?? {};
  for (const [name, schema] of Object.entries(props)) {
    walkDescriptions(schema, name, (p, owner) => { docs[p] = owner.description as string; });
  }
  return docs;
}

/**
 * Strip every index_dispatch param description, nested ones included, except
 * the curated set, which gets its curated sentence. Types, enums, `required`,
 * `not` and constraints such as maxLength are untouched. Must run after
 * withDynamicInstructionBodyLimits, which re-injects body descriptions.
 *
 * @param fullSchema - index_dispatch inputSchema (not mutated)
 * @returns A compacted copy
 * @throws Error when a curated param is missing from the schema
 */
export function compactDispatchSchema(fullSchema: JsonObject): JsonObject {
  const schema = JSON.parse(JSON.stringify(fullSchema)) as JsonObject;
  const props = (schema.properties as JsonObject | undefined) ?? {};
  for (const [name, sub] of Object.entries(props)) {
    walkDescriptions(sub, name, (_p, owner) => { delete owner.description; });
    const curated = CURATED_DISPATCH_PARAM_DOCS[name];
    if (curated && sub && typeof sub === 'object') (sub as JsonObject).description = curated;
  }
  const missing = Object.keys(CURATED_DISPATCH_PARAM_DOCS).filter(n => !(n in props));
  if (missing.length) throw new Error(`index_dispatch schema lacks curated params: ${missing.join(', ')}`);
  return schema;
}
