/**
 * Pure state logic for the dsh-mcp-skill-manager host half.
 *
 * Deliberately dependency-free (no Cordis, no schemastery): every function
 * here is unit-testable with plain `node --test` and is the single source of
 * truth for the state semantics shared by the manager_* tools, the RPC
 * surface, the skill-catalog shadow provider, and the MCP restrict/mount
 * logic in lib/index.js.
 *
 * All functions operate on plain JSON-shaped state objects:
 *   state = { groups: [{ id, name, enabled, skills: string[] }],
 *             sessions: { [sessionId]: { enabledGroupIds: string[] } },
 *             mcp: [{ serverName, transport, command?, args?, env?, url?,
 *                    enabled, addedByUser }] }
 *
 * sessions[sessionId].enabledGroupIds overrides the global enabled set for
 * that session (agent.id === sessionId); an absent entry follows the global
 * behavior and an empty array injects nothing.
 */

import { McpError } from './errors.js';

/** Same domain as dsh-mcp-client's SERVER_NAME_PATTERN. */
export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** Validate a serverName against the dsh-mcp-client domain. */
export function isValidServerName(name) {
  return typeof name === 'string' && SERVER_NAME_PATTERN.test(name);
}

/**
 * The injected skill set: the union of skill names across all enabled groups.
 * A skill listed in several enabled groups appears exactly once (Set dedup);
 * disabled groups contribute nothing.
 * @param state - the resolved manager state.
 * @returns a Set of skill names to keep model/user invocable.
 */
export function enabledSkillNames(state) {
  const set = new Set();
  for (const group of state.groups) {
    if (!group.enabled) continue;
    for (const skill of group.skills) set.add(skill);
  }
  return set;
}

/**
 * The injected skill set for one session. An entry in state.sessions is an
 * explicit override: the union of its groups' skills, regardless of those
 * groups' global enabled flags. A session without an entry follows the global
 * union. Ids of deleted groups are dropped on read; [] injects nothing.
 * @param state - the resolved manager state.
 * @param sessionId - the session (agent id) to resolve for.
 * @returns a Set of skill names to keep model/user invocable in that session.
 */
export function enabledSkillNamesFor(state, sessionId) {
  const override = state.sessions?.[sessionId];
  if (override === undefined) return enabledSkillNames(state);
  const byId = new Map(state.groups.map((group) => [group.id, group]));
  const set = new Set();
  for (const id of override.enabledGroupIds) {
    const group = byId.get(id);
    if (group === undefined) continue;
    for (const skill of group.skills) set.add(skill);
  }
  return set;
}

/**
 * Reported selection for one session: override null means the session follows
 * the global toggles; otherwise enabledGroupIds is its explicit selection.
 * Ids of deleted groups are filtered from both the reported override and the
 * effective list.
 * @param state - the resolved manager state.
 * @param sessionId - the session (agent id) to report for.
 * @returns {{ override: { enabledGroupIds: string[] } | null, effectiveGroupIds: string[] }} the selection.
 */
export function sessionSelection(state, sessionId) {
  const entry = state.sessions?.[sessionId];
  const known = new Set(state.groups.map((group) => group.id));
  const override = entry === undefined
    ? null
    : { enabledGroupIds: entry.enabledGroupIds.filter((id) => known.has(id)) };
  return {
    override,
    effectiveGroupIds: override === null
      ? state.groups.filter((group) => group.enabled).map((group) => group.id)
      : [...override.enabledGroupIds],
  };
}

/** Find one group by stable id; undefined when absent. */
export function groupById(state, id) {
  return state.groups.find((group) => group.id === id);
}

/**
 * Append multiple skill names to a group in ONE immutable update (deduped).
 * The host batch RPC uses this so adding N skills costs one write + one
 * catalog invalidation instead of N writes + N invalidations.
 */
export function addSkillsToGroup(state, id, names) {
  const group = state.groups.find((g) => g.id === id);
  if (group === undefined) throw new McpError('not-found', `group "${id}" does not exist`, { id });
  const seen = new Set(group.skills);
  const added = [];
  for (const name of names) {
    if (!seen.has(name)) {
      seen.add(name);
      added.push(name);
    }
  }
  if (added.length === 0) return state;
  return {
    ...state,
    groups: state.groups.map((g) => (g.id === id ? { ...g, skills: [...g.skills, ...added] } : g)),
  };
}

/** Remove multiple skill names from a group in ONE immutable update. */
export function removeSkillsFromGroup(state, id, names) {
  const group = state.groups.find((g) => g.id === id);
  if (group === undefined) throw new McpError('not-found', `group "${id}" does not exist`, { id });
  const remove = new Set(names);
  const remaining = group.skills.filter((name) => !remove.has(name));
  if (remaining.length === group.skills.length) return state;
  return {
    ...state,
    groups: state.groups.map((g) => (g.id === id ? { ...g, skills: remaining } : g)),
  };
}

/** Find one MCP server entry by serverName; undefined when absent. */
export function mcpServerByName(state, serverName) {
  return state.mcp.find((server) => server.serverName === serverName);
}

/**
 * Live tool names of one MCP server: `mcp__<serverName>__<tool>`.
 * @param schemas - `ctx.tools.getAll()` result (array of ToolDefinition).
 * @param serverName - the MCP server namespace.
 * @returns exact live tool names owned by that server.
 */
export function toolsOfServer(schemas, serverName) {
  const prefix = `mcp__${serverName}__`;
  return schemas.filter((tool) => tool.name.startsWith(prefix)).map((tool) => tool.name);
}

/**
 * Exact deny list for every disabled server against the live tool surface.
 * Only names that are currently registered are returned: `tools.restrict`
 * throws on unknown names, so callers must never deny a name that is not
 * live (offline servers with zero tools are skipped here).
 * @param state - the resolved manager state.
 * @param schemas - `ctx.tools.getAll()` result.
 * @returns exact live tool names to deny.
 */
export function denyNamesForDisabled(state, schemas) {
  const disabled = state.mcp.filter((server) => !server.enabled).map((server) => server.serverName);
  if (disabled.length === 0) return [];
  const live = schemas.map((tool) => tool.name).filter((name) => name.startsWith('mcp__'));
  const deny = [];
  for (const server of disabled) {
    const prefix = `mcp__${server}__`;
    for (const name of live) if (name.startsWith(prefix)) deny.push(name);
  }
  return deny;
}

/**
 * Build the dsh-mcp-client plugin config for one user server entry.
 * @param server - a state.mcp entry (transport stdio or streamable-http).
 * @returns a lossless-JSON config object accepted by dsh-mcp-client's Config.
 */
export function mcpClientConfig(server) {
  if (server.transport === 'stdio') {
    return {
      serverName: server.serverName,
      transport: 'stdio',
      command: server.command,
      args: server.args ?? [],
      env: server.env ?? {},
      toolCallTimeoutMs: 60000,
      failOnStartupError: false,
    };
  }
  return {
    serverName: server.serverName,
    transport: 'streamable-http',
    url: server.url,
    headers: {},
    toolCallTimeoutMs: 60000,
    failOnStartupError: false,
  };
}

/**
 * Build the official Connectors ServerDraft for one user server entry.
 * Secret values stay plain so the official saveServer stores them in the
 * credential service; empty values and existing `${credential:...}` templates
 * are kept as literal non-secret rows.
 * @param server - a state.mcp entry (transport stdio or streamable-http).
 * @returns a lossless-JSON draft accepted by the connectors saveServer API.
 */
export function connectorImportDraft(server) {
  if (server.transport === 'stdio') {
    const env = Object.entries(server.env ?? {}).map(([key, value]) => ({
      key,
      value,
      secret: value !== '' && !value.includes('${credential:'),
    }));
    return {
      name: server.serverName,
      transport: 'stdio',
      url: '',
      headers: [],
      command: server.command ?? '',
      args: [...(server.args ?? [])],
      env,
      cwd: '',
      auth: 'none',
      token: '',
      clientId: '',
      scope: '',
    };
  }
  return {
    name: server.serverName,
    transport: 'streamable-http',
    url: server.url ?? '',
    headers: [],
    command: '',
    args: [],
    env: [],
    cwd: '',
    auth: 'none',
    token: '',
    clientId: '',
    scope: '',
  };
}

/**
 * Render one received argument for field-level validation details.
 * @param value - the raw argument value.
 * @returns a short string describing the value.
 */
export function receivedField(value) {
  if (value === undefined) return 'missing';
  if (typeof value === 'string') return value.length === 0 ? 'empty' : value;
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length === 0 ? 'empty' : 'invalid';
  return typeof value;
}

/**
 * Validate a user-supplied MCP server descriptor (tool/RPC `manager_mcp_add`
 * input). Throws McpError('invalid-args') with field-level details on any violation.
 * @param input - raw args object.
 * @returns a normalized plain object with only the fields the state stores.
 */
export function validateMcpServerInput(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new McpError('invalid-args', 'mcp server input must be an object', {
      input: receivedField(input),
    });
  }
  const { serverName, transport } = input;
  if (typeof serverName !== 'string' || !isValidServerName(serverName)) {
    throw new McpError('invalid-args', `serverName must be a string matching ${SERVER_NAME_PATTERN.source}`, {
      serverName: receivedField(serverName),
    });
  }
  if (transport !== 'stdio' && transport !== 'streamable-http') {
    throw new McpError('invalid-args', 'transport must be "stdio" or "streamable-http"', {
      transport: receivedField(transport),
    });
  }
  if (transport === 'stdio') {
    if (typeof input.command !== 'string' || input.command.length === 0) {
      throw new McpError('invalid-args', 'stdio transport requires a non-empty command', {
        command: receivedField(input.command),
      });
    }
  } else if (typeof input.url !== 'string' || input.url.length === 0) {
    throw new McpError('invalid-args', 'streamable-http transport requires a non-empty url', {
      url: receivedField(input.url),
    });
  }
  if (input.args !== undefined && (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== 'string'))) {
    throw new McpError('invalid-args', 'args must be an array of strings', {
      args: Array.isArray(input.args) ? 'invalid' : receivedField(input.args),
    });
  }
  if (input.env !== undefined) {
    if (typeof input.env !== 'object' || input.env === null || Array.isArray(input.env)) {
      throw new McpError('invalid-args', 'env must be an object of string values', {
        env: receivedField(input.env),
      });
    }
    for (const [key, value] of Object.entries(input.env)) {
      if (typeof value !== 'string') {
        throw new McpError('invalid-args', `env.${key} must be a string`, {
          [`env.${key}`]: receivedField(value),
        });
      }
    }
  }
  return {
    serverName,
    transport,
    ...(transport === 'stdio'
      ? { command: input.command, args: input.args ?? [], env: input.env ?? {} }
      : { url: input.url }),
  };
}

/**
 * Fresh plain-JSON copy of the state (scalar fields only; never live data).
 * @param state - the resolved (frozen) manager state.
 * @returns an independent JSON-safe snapshot.
 */
export function snapshotState(state) {
  return {
    groups: state.groups.map((group) => ({
      id: group.id,
      name: group.name,
      enabled: group.enabled,
      skills: [...group.skills],
    })),
    sessions: Object.fromEntries(
      Object.entries(state.sessions ?? {}).map(([sessionId, entry]) => [
        sessionId,
        { enabledGroupIds: [...entry.enabledGroupIds] },
      ]),
    ),
    mcp: state.mcp.map((server) => ({
      serverName: server.serverName,
      transport: server.transport,
      ...(server.command !== undefined ? { command: server.command } : {}),
      ...(server.args !== undefined ? { args: [...server.args] } : {}),
      ...(server.env !== undefined ? { env: { ...server.env } } : {}),
      ...(server.url !== undefined ? { url: server.url } : {}),
      enabled: server.enabled,
      addedByUser: server.addedByUser,
    })),
  };
}
