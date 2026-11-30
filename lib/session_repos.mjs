/**
 * @fileoverview Per-chat session Git repository and worktree state store and
 * resolver for `source-control`.
 *
 * Aggregates Git repositories and worktrees associated with a conversation:
 * 1. Session workspace folders (from MCP `_meta` or `agentapi get-conversation-metadata`)
 * 2. Project folder resources (`~/.gemini/config/projects/<project_id>.json`)
 * 3. Session repositories/worktrees registered via `git_register` / `git_unregister`
 *    persisted in `${PLUGIN_DATA}/sessions/<conversation_id>.json`
 */

import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOME = homedir();
const GIT_TOOL_RE =
  /(?:^|_)((?:git|worktree)_(?:register|unregister|list|add|remove))$/;

const DEFAULT_PROJECTS_DIRS = [
  join(HOME, '.gemini', 'config', 'projects'),
  join(HOME, '.gemini', 'config_dev', 'projects'),
];

const AGENTAPI_CANDIDATES = [
  process.env.AGENTAPI_BIN || '',
  join(HOME, '.local', 'bin', 'agentapi'),
  'agentapi',
].filter(Boolean);

/**
 * Caches enclosing `.git` root lookups by normalized directory path.
 * @type {Map<string, { gitRoot: string, checkedAt: number }>}
 */
const enclosingGitRootCache = new Map();
const ENCLOSING_GIT_ROOT_TTL_MS = 30000;

/**
 * Resolves the plugin data directory (`${PLUGIN_DATA}`).
 */
export function resolvePluginDataDir(options = {}) {
  const raw =
    options.pluginDataDir ||
    process.env.PLUGIN_DATA ||
    join(HOME, '.gemini', 'antigravity', 'plugin_data', 'source-control');
  return resolve(raw);
}

function sanitizeConversationId(conversationId) {
  const clean = String(conversationId || '').trim();
  if (!clean) return '';
  return clean.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function resolveSessionFilePath(conversationId, options = {}) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return '';
  return join(resolvePluginDataDir(options), 'sessions', `${safeId}.json`);
}

function loadSessionRepoStore(conversationId, options = {}) {
  const filePath = resolveSessionFilePath(conversationId, options);
  const store = {
    mcpEntries: new Map(),
    unregisteredPaths: new Set(),
    baseRefOverrides: new Map(),
    stepCounter: 0,
  };
  if (!filePath || !existsSync(filePath)) {
    return store;
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (Array.isArray(raw?.mcpEntries)) {
      for (const item of raw.mcpEntries) {
        if (!item?.path) continue;
        const registeredStep = Number(item.registeredStep ?? 0);
        const updatedStep = Number(item.updatedStep ?? registeredStep);
        if (updatedStep >= store.stepCounter) {
          store.stepCounter = updatedStep + 1;
        }
        store.mcpEntries.set(item.path, {
          path: item.path,
          baseRef: String(item.baseRef || ''),
          label: String(item.label || ''),
          registeredStep,
          updatedStep,
          updatedAt: String(item.updatedAt || ''),
        });
      }
    }
    if (Array.isArray(raw?.unregisteredPaths)) {
      for (const p of raw.unregisteredPaths) {
        if (typeof p === 'string' && p) {
          store.unregisteredPaths.add(p);
        }
      }
    }
    if (raw?.baseRefOverrides && typeof raw.baseRefOverrides === 'object') {
      for (const [k, v] of Object.entries(raw.baseRefOverrides)) {
        const cleanPath = normalizeRepoPath(k);
        const cleanRef = String(v || '').trim();
        if (cleanPath && cleanRef) {
          store.baseRefOverrides.set(cleanPath, cleanRef);
        }
      }
    }
  } catch {
    // Ignore malformed session file
  }
  return store;
}

function saveSessionRepoStore(conversationId, store, options = {}) {
  const filePath = resolveSessionFilePath(conversationId, options);
  if (!filePath) return;
  mkdirSync(dirname(filePath), { recursive: true });
  const baseRefOverrides = {};
  if (store.baseRefOverrides instanceof Map) {
    for (const [k, v] of store.baseRefOverrides.entries()) {
      if (k && v) baseRefOverrides[k] = v;
    }
  }
  const payload = {
    version: 1,
    conversationId: String(conversationId || '').trim(),
    updatedAt: new Date().toISOString(),
    mcpEntries: [...store.mcpEntries.values()],
    unregisteredPaths: [...store.unregisteredPaths],
    ...(Object.keys(baseRefOverrides).length > 0 ? { baseRefOverrides } : {}),
  };
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  renameSync(tmpFile, filePath);
}

/**
 * Sets or clears a per-conversation base-ref override for a repository/worktree.
 * Passing an empty `baseRef` clears the override and returns to auto-detection.
 */
export function setSessionRepoBaseRef(
  conversationId,
  repoPath,
  baseRef = '',
  options = {}
) {
  const cleanConv = String(conversationId || '').trim();
  const rawNormalized = normalizeRepoPath(repoPath);
  if (!cleanConv || !rawNormalized) {
    throw new Error('conversationId and path are required');
  }
  const normPath = findEnclosingGitRoot(rawNormalized) || rawNormalized;
  const cleanRef = String(baseRef || '').trim();
  const store = loadSessionRepoStore(cleanConv, options);

  if (cleanRef) {
    store.baseRefOverrides.set(normPath, cleanRef);
  } else {
    store.baseRefOverrides.delete(normPath);
    const mcpEntry = store.mcpEntries.get(normPath);
    if (mcpEntry && mcpEntry.baseRef) {
      mcpEntry.baseRef = '';
    }
  }

  saveSessionRepoStore(cleanConv, store, options);
  return {
    ok: true,
    conversationId: cleanConv,
    path: normPath,
    baseRef: cleanRef,
    baseRefOverridden: Boolean(cleanRef),
  };
}

/**
 * Queries `agentapi get-conversation-metadata <conversationId>` on demand.
 */
export async function fetchConversationMetadata(conversationId, options = {}) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) return {};
  if (typeof options.execAgentApi === 'function') {
    try {
      const res = await options.execAgentApi([
        'get-conversation-metadata',
        cleanId,
      ]);
      return res?.metadata || res || {};
    } catch {
      return {};
    }
  }

  for (const bin of AGENTAPI_CANDIDATES) {
    if (bin.includes('/') && !existsSync(bin)) continue;
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['get-conversation-metadata', cleanId],
        {
          timeout: 3500,
          maxBuffer: 4 * 1024 * 1024,
        }
      );
      const text = String(stdout || '');
      const jsonStart = text.indexOf('{');
      if (jsonStart === -1) continue;
      const parsed = JSON.parse(text.slice(jsonStart));
      return (
        parsed?.response?.conversationMetadata?.metadata ||
        parsed?.conversationMetadata?.metadata ||
        parsed?.metadata ||
        {}
      );
    } catch {
      // Try next candidate
    }
  }
  return {};
}

/**
 * Normalizes a directory path (`file://`, `~/`, relative, trailing slashes).
 */
export function normalizeRepoPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    try {
      trimmed = decodeURIComponent(new URL(trimmed).pathname);
    } catch {
      trimmed = trimmed.replace(/^file:\/\//, '');
    }
  } else if (trimmed === '~') {
    trimmed = HOME;
  } else if (trimmed.startsWith('~/')) {
    trimmed = join(HOME, trimmed.slice(2));
  }
  const resolved = resolve(trimmed);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

/**
 * Formats a concise human-readable path string (`~/...`).
 */
export function formatRepoDisplayPath(repoPath) {
  if (!repoPath) return '';
  if (repoPath === HOME) return '~';
  if (repoPath.startsWith(`${HOME}/`)) {
    return `~/${repoPath.slice(HOME.length + 1)}`;
  }
  return repoPath;
}

/**
 * Resolves the enclosing Git worktree root directory by walking upward for `.git`
 * (either a directory for a main checkout or a file for a linked worktree).
 * Returns `''` if `dirPath` is not inside a Git worktree on disk.
 */
export function findEnclosingGitRoot(dirPath) {
  const norm = normalizeRepoPath(dirPath);
  if (!norm) return '';
  const now = Date.now();
  const cached = enclosingGitRootCache.get(norm);
  if (cached && now - cached.checkedAt < ENCLOSING_GIT_ROOT_TTL_MS) {
    if (!cached.gitRoot || existsSync(cached.gitRoot)) {
      return cached.gitRoot;
    }
  }
  if (!existsSync(norm)) {
    enclosingGitRootCache.set(norm, { gitRoot: '', checkedAt: now });
    return '';
  }
  let curr = norm;
  for (let depth = 0; depth < 32; depth++) {
    if (existsSync(join(curr, '.git'))) {
      enclosingGitRootCache.set(norm, { gitRoot: curr, checkedAt: now });
      return curr;
    }
    const parent = dirname(curr);
    if (!parent || parent === curr) break;
    curr = parent;
  }
  enclosingGitRootCache.set(norm, { gitRoot: '', checkedAt: now });
  return '';
}

/**
 * Extracts normalized workspace folder paths from conversation metadata.
 */
export function extractWorkspacePathsFromMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') return [];
  const paths = [];
  const seen = new Set();

  const addRaw = (raw) => {
    const norm = normalizeRepoPath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      paths.push(norm);
    }
  };

  const direct = metadata.workspaceUris ?? metadata.workspace_uris ?? [];
  if (Array.isArray(direct)) {
    for (const u of direct) {
      if (typeof u === 'string') addRaw(u);
    }
  }

  const wsList = metadata.workspaces ?? [];
  if (Array.isArray(wsList)) {
    for (const w of wsList) {
      const u =
        w?.gitRootAbsoluteUri ||
        w?.git_root_absolute_uri ||
        w?.workspaceFolderAbsoluteUri ||
        w?.workspace_folder_absolute_uri;
      if (typeof u === 'string') addRaw(u);
    }
  }

  return paths;
}

/**
 * Extracts folder resources from a `Resources` protojson object.
 */
function extractResourcesArray(resourcesWrapper) {
  const list = resourcesWrapper?.resources;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const r of list) {
    const folderUri =
      r?.folderUri ||
      r?.folder_uri ||
      r?.gitFolder?.folderUri ||
      r?.git_folder?.folder_uri ||
      '';
    const norm = normalizeRepoPath(folderUri);
    if (!norm) continue;
    out.push({
      path: norm,
      isGit: Boolean(r?.gitFolder || r?.git_folder),
      defaultBranch:
        r?.gitFolder?.defaultBranch || r?.git_folder?.default_branch || '',
    });
  }
  return out;
}

/**
 * Reads associated folders for a project (`~/.gemini/config/projects/<projectId>.json`).
 */
export function loadProjectFolders(projectId, environmentId = '', options = {}) {
  const cleanId = String(projectId || '').trim();
  if (
    !cleanId ||
    cleanId === 'outside-of-project' ||
    cleanId === 'default-cli-project' ||
    cleanId.includes('/') ||
    cleanId.includes('..')
  ) {
    return { projectId: cleanId, projectName: '', folders: [] };
  }

  const projectsDirs = options.projectsDirs || DEFAULT_PROJECTS_DIRS;
  let projJson = null;
  for (const dir of projectsDirs) {
    const candidate = join(dir, `${cleanId}.json`);
    if (existsSync(candidate)) {
      try {
        projJson = JSON.parse(readFileSync(candidate, 'utf-8'));
        break;
      } catch {
        // Ignore malformed project JSON
      }
    }
  }

  if (!projJson || typeof projJson !== 'object') {
    return { projectId: cleanId, projectName: '', folders: [] };
  }

  const projectName = String(projJson.name || '').trim();
  const seen = new Set();
  const folders = [];

  const addFolder = (entry, envName = '') => {
    if (!entry?.path || seen.has(entry.path)) return;
    seen.add(entry.path);
    folders.push({
      path: entry.path,
      isGit: Boolean(entry.isGit),
      defaultBranch: entry.defaultBranch || '',
      envName,
    });
  };

  if (environmentId) {
    const envs = projJson.environments?.environments;
    if (Array.isArray(envs)) {
      const matchedEnv = envs.find((e) => e?.id === environmentId);
      if (matchedEnv) {
        for (const item of extractResourcesArray(matchedEnv.resources)) {
          addFolder(item, matchedEnv.name || '');
        }
      }
    }
  }

  for (const item of extractResourcesArray(
    projJson.projectResources ?? projJson.project_resources
  )) {
    addFolder(item, '');
  }

  return {
    projectId: cleanId,
    projectName,
    folders,
  };
}

/**
 * Canonicalizes a `git_*` or `worktree_*` tool name to `git_register`,
 * `git_unregister`, or `git_list`.
 */
function canonicalizeGitToolName(rawTool) {
  if (
    rawTool === 'git_register' ||
    rawTool === 'git_add' ||
    rawTool === 'worktree_register' ||
    rawTool === 'worktree_add'
  ) {
    return 'git_register';
  }
  if (
    rawTool === 'git_unregister' ||
    rawTool === 'git_remove' ||
    rawTool === 'worktree_unregister' ||
    rawTool === 'worktree_remove'
  ) {
    return 'git_unregister';
  }
  if (rawTool === 'git_list' || rawTool === 'worktree_list') {
    return 'git_list';
  }
  return rawTool;
}

/**
 * Extracts a normalized `git_*` action from a trajectory or transcript step.
 */
export function extractGitStepAction(step, options = {}) {
  if (!step) return null;
  const status = step.status || '';
  const allowInFlight = options.allowInFlight === true;
  if (status && status !== 'CORTEX_STEP_STATUS_DONE' && status !== 'DONE') {
    if (
      !allowInFlight ||
      (status !== 'CORTEX_STEP_STATUS_RUNNING' &&
        status !== 'CORTEX_STEP_STATUS_PENDING')
    ) {
      return null;
    }
  }

  if (
    step.type === 'CORTEX_STEP_TYPE_MCP_TOOL' ||
    step.type === 'CORTEX_STEP_TYPE_GENERIC'
  ) {
    const mcpTool = step.mcpTool || step.mcp_tool;
    if (mcpTool?.isError || mcpTool?.is_error) {
      return null;
    }
    const toolCall =
      mcpTool?.toolCall ||
      mcpTool?.tool_call ||
      step.metadata?.toolCall ||
      step.metadata?.tool_call;
    const rawName = toolCall?.name || '';
    const match = GIT_TOOL_RE.exec(rawName);
    if (match) {
      const canonicalTool = canonicalizeGitToolName(match[1]);
      let args = {};
      const argsJson =
        toolCall?.argumentsJson ?? toolCall?.arguments_json ?? '';
      if (typeof argsJson === 'string' && argsJson.trim()) {
        try {
          args = JSON.parse(argsJson);
        } catch {
          return null;
        }
      } else if (argsJson && typeof argsJson === 'object') {
        args = argsJson;
      }

      return {
        toolCallId: toolCall?.id || '',
        toolName: canonicalTool,
        args,
        createdAt: step.metadata?.createdAt || step.metadata?.created_at || '',
      };
    }
  }

  if (
    step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND' ||
    step.type === 'CORTEX_STEP_TYPE_GENERIC'
  ) {
    const metaToolCall = step.metadata?.toolCall || step.metadata?.tool_call;
    const argsJson =
      metaToolCall?.argumentsJson ?? metaToolCall?.arguments_json ?? '';
    let cmdLine = '';
    if (
      typeof argsJson === 'string' &&
      (argsJson.includes('git_') || argsJson.includes('worktree_'))
    ) {
      try {
        const parsed = JSON.parse(argsJson);
        cmdLine = parsed.CommandLine || '';
      } catch {
        return null;
      }
    }
    if (!cmdLine) return null;
    const cliMatch =
      /--cli\s+(?:[a-z0-9_]*_)?((?:git|worktree)_(?:register|unregister|list))\s+'([^']+)'/.exec(
        cmdLine
      );
    if (!cliMatch) return null;
    try {
      const args = JSON.parse(cliMatch[2]);
      return {
        toolCallId: metaToolCall?.id || '',
        toolName: canonicalizeGitToolName(cliMatch[1]),
        args,
        createdAt: step.metadata?.createdAt || step.metadata?.created_at || '',
      };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Applies a single `git_*` action onto the session repository fold state.
 */
export function applyGitAction(state, action, stepIndex) {
  const { toolName, args, createdAt } = action;
  const rawPath =
    args.path ||
    args.repo_path ||
    args.repoPath ||
    args.worktree_path ||
    args.worktreePath ||
    '';
  const rawNormalized = normalizeRepoPath(rawPath);
  if (!rawNormalized) return;

  const enclosingRoot = findEnclosingGitRoot(rawNormalized);
  const repoPath = enclosingRoot || rawNormalized;

  if (toolName === 'git_register') {
    state.unregisteredPaths.delete(repoPath);
    state.unregisteredPaths.delete(rawNormalized);
    const prev = state.mcpEntries.get(repoPath);
    const baseRef = String(
      args.base_ref ?? args.baseRef ?? prev?.baseRef ?? ''
    ).trim();
    const label = String(
      args.label ?? args.description ?? prev?.label ?? ''
    ).trim();

    state.mcpEntries.set(repoPath, {
      path: repoPath,
      baseRef,
      label,
      registeredStep: prev ? prev.registeredStep : stepIndex,
      updatedStep: stepIndex,
      updatedAt: createdAt || prev?.updatedAt || '',
    });
    return;
  }

  if (toolName === 'git_unregister') {
    state.mcpEntries.delete(repoPath);
    state.mcpEntries.delete(rawNormalized);
    state.unregisteredPaths.add(repoPath);
    state.unregisteredPaths.add(rawNormalized);
  }
}

/**
 * Resolves all Git repositories and worktrees associated with a conversation:
 * - Session workspace folders (if inside a Git worktree)
 * - Project resource folders (if flagged `isGit` or inside a Git worktree)
 * - MCP-registered repositories/worktrees (`git_register` / `git_unregister`)
 *
 * @param {string} conversationId
 * @param {?Object=} pendingAction Optional MCP action to apply and persist
 * @param {Object=} options Optional overrides (`pluginDataDir`, `workspacePaths`, `metadata`, `projectsDirs`)
 */
export async function getSessionRepoState(
  conversationId,
  pendingAction = null,
  options = {}
) {
  const sessionStore = loadSessionRepoStore(conversationId, options);

  if (pendingAction) {
    const nextStep = sessionStore.stepCounter++;
    applyGitAction(sessionStore, pendingAction, nextStep);
    if (conversationId) {
      saveSessionRepoStore(conversationId, sessionStore, options);
    }
  }

  let metadata = options.metadata || null;
  if (!metadata && !Array.isArray(options.workspacePaths) && conversationId) {
    metadata = await fetchConversationMetadata(conversationId, options);
  }
  metadata = metadata || {};

  // 1. Session workspace folders
  const workspacePaths = Array.isArray(options.workspacePaths)
    ? options.workspacePaths.map((p) => normalizeRepoPath(p)).filter(Boolean)
    : extractWorkspacePathsFromMetadata(metadata);

  // 2. Project resource folders
  const projectId = String(
    options.projectId || metadata.projectId || metadata.project_id || ''
  ).trim();
  const environmentId = String(
    options.environmentId ||
      metadata.environmentId ||
      metadata.environment_id ||
      ''
  ).trim();
  const projectInfo = loadProjectFolders(projectId, environmentId, options);

  const byPath = new Map();

  const ensureEntry = (repoPath, source, extra = {}) => {
    if (!repoPath || sessionStore.unregisteredPaths.has(repoPath)) return null;
    let item = byPath.get(repoPath);
    if (!item) {
      const exists = existsSync(repoPath);
      const gitRoot = exists ? findEnclosingGitRoot(repoPath) : '';
      item = {
        path: repoPath,
        uri: `file://${repoPath}`,
        name: basename(repoPath) || '/',
        displayPath: formatRepoDisplayPath(repoPath),
        label: '',
        baseRef: '',
        sources: [],
        primarySource: source,
        registeredStep: -1,
        updatedStep: -1,
        updatedAt: '',
        existsOnDisk: exists,
        isGitRepo: Boolean(gitRoot),
      };
      byPath.set(repoPath, item);
    }
    if (!item.sources.includes(source)) {
      item.sources.push(source);
    }
    if (extra.label && !item.label) {
      item.label = extra.label;
    }
    if (extra.overrideLabel) {
      item.label = extra.overrideLabel;
    }
    if (extra.baseRef && !item.baseRef) {
      item.baseRef = extra.baseRef;
    }
    if (extra.overrideBaseRef) {
      item.baseRef = extra.overrideBaseRef;
    }
    if (
      typeof extra.registeredStep === 'number' &&
      extra.registeredStep >= 0
    ) {
      item.registeredStep = extra.registeredStep;
    }
    if (typeof extra.updatedStep === 'number' && extra.updatedStep >= 0) {
      item.updatedStep = extra.updatedStep;
    }
    if (extra.updatedAt) {
      item.updatedAt = extra.updatedAt;
    }
    return item;
  };

  for (const wsPath of workspacePaths) {
    const gitRoot = findEnclosingGitRoot(wsPath);
    if (gitRoot) {
      ensureEntry(gitRoot, 'workspace');
    } else if (options.includeNonGitWorkspaces === true) {
      ensureEntry(wsPath, 'workspace');
    }
  }

  for (const pf of projectInfo.folders) {
    const gitRoot = findEnclosingGitRoot(pf.path);
    if (gitRoot || pf.isGit) {
      ensureEntry(gitRoot || pf.path, 'project', {
        label: projectInfo.projectName || pf.envName || '',
        baseRef: pf.defaultBranch || '',
      });
    }
  }

  for (const mcpItem of sessionStore.mcpEntries.values()) {
    ensureEntry(mcpItem.path, 'mcp', {
      overrideLabel: mcpItem.label || undefined,
      overrideBaseRef: mcpItem.baseRef || undefined,
      registeredStep: mcpItem.registeredStep,
      updatedStep: mcpItem.updatedStep,
      updatedAt: mcpItem.updatedAt,
    });
  }

  for (const item of byPath.values()) {
    const overrideRef = sessionStore.baseRefOverrides.get(item.path);
    if (overrideRef) {
      item.baseRef = overrideRef;
      item.baseRefOverridden = true;
    } else {
      item.baseRefOverridden = Boolean(
        sessionStore.mcpEntries.get(item.path)?.baseRef
      );
    }
  }

  const allRepos = [...byPath.values()];
  const sourceOrder = { workspace: 1, project: 2, mcp: 3 };

  const repositories = allRepos.map((item) => {
    const isMcp = item.sources.includes('mcp');
    const primarySource = item.sources.includes('workspace')
      ? 'workspace'
      : item.sources.includes('project')
      ? 'project'
      : 'mcp';
    return {
      ...item,
      primarySource,
      isMcpRegistered: isMcp,
    };
  });

  repositories.sort((a, b) => {
    const orderA = sourceOrder[a.primarySource] || 99;
    const orderB = sourceOrder[b.primarySource] || 99;
    if (orderA !== orderB) return orderA - orderB;
    if (b.updatedStep !== a.updatedStep) return b.updatedStep - a.updatedStep;
    return a.path.localeCompare(b.path);
  });

  return {
    conversationId,
    projectId: projectInfo.projectId,
    projectName: projectInfo.projectName,
    repositories,
  };
}
