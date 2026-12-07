/**
 * @fileoverview Source Control & Worktree Inspector Sidecar Backend (`git_ui`).
 *
 * Serves the Source Control web UI and JSON APIs for listing session/project/MCP
 * Git repositories & worktrees, inspecting live status/diffs/commit stacks,
 * reading file context lines, and performing scoped Git mutations (`stage`,
 * `unstage`, `discard`, `commit`).
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  commitRepositoryChanges,
  discardChanges,
  formatDiffReviewMessage,
  getRepositoryDiff,
  getRepositoryFileLines,
  inspectGitRepository,
  invalidateRepositoryCaches,
  listRepositoryBaseRefs,
  normalizeDiffRevSpec,
  resolveRepositoryFromQuery,
  stageChanges,
  unstageChanges,
  verifyGitCommitRef,
} from '../../lib/git_service.mjs';
import {
  getSessionRepoState,
  setSessionRepoBaseRef,
} from '../../lib/session_repos.mjs';
import { HttpResponse, RawSidecarServer } from '../../lib/sidecar_http.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_ASSETS = {
  '/icons.js': ['icons.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const cachedAssets = new Map([
  ['index.html', readFileSync(join(__dirname, 'index.html'), 'utf-8')],
  ...Object.values(STATIC_ASSETS).map(([file]) => [
    file,
    readFileSync(join(__dirname, file), 'utf-8'),
  ]),
]);

const app = new RawSidecarServer();

async function buildRootsPayload(conversationId) {
  const sessionState = await getSessionRepoState(conversationId);
  const repositories = await Promise.all(
    sessionState.repositories.map((entry) => inspectGitRepository(entry))
  );

  return {
    conversationId,
    projectId: sessionState.projectId,
    projectName: sessionState.projectName,
    repositories,
    timestamp: Date.now(),
  };
}

async function buildInitialBootState(url) {
  const params = url?.searchParams;
  const conversationId = String(params?.get('conversationId') || '').trim();
  const sessionState = await getSessionRepoState(conversationId);
  const rawRepos = sessionState.repositories || [];
  if (rawRepos.length === 0) {
    return {
      rootsData: {
        conversationId,
        projectId: sessionState.projectId,
        projectName: sessionState.projectName,
        repositories: [],
        timestamp: Date.now(),
      },
      selectedRootPath: '',
      diffData: null,
    };
  }

  const repoQuery =
    params?.get('repo') || params?.get('path') || params?.get('root') || '';
  const selectedRootPath =
    resolveRepositoryFromQuery(repoQuery, rawRepos) || rawRepos[0].path;
  const matchedEntry =
    rawRepos.find((r) => r.path === selectedRootPath) || rawRepos[0];

  const hasExplicitRev = Boolean(
    params?.has('rev') || params?.has('mode') || params?.has('commit')
  );
  const revSpec = normalizeDiffRevSpec({
    rev: params?.get('rev') || '',
    mode: params?.get('mode') || '',
    commit: params?.get('commit') || '',
  });
  const targetFile = (params?.get('file') || '').trim().replace(/^\/+/, '');
  const targetLines = params?.get('lines') || params?.get('line') || '';

  const [repositories, diffData] = await Promise.all([
    Promise.all(rawRepos.map((entry) => inspectGitRepository(entry))),
    matchedEntry?.existsOnDisk && matchedEntry?.isGitRepo
      ? getRepositoryDiff(matchedEntry.path, {
          mode: revSpec.mode || 'working',
          baseRef: matchedEntry.baseRef || '',
          commit: revSpec.commit || '',
          context: 3,
          targetFile,
          targetLines,
          hasExplicitRev,
        })
      : Promise.resolve(null),
  ]);

  const rootsData = {
    conversationId,
    projectId: sessionState.projectId,
    projectName: sessionState.projectName,
    repositories,
    timestamp: Date.now(),
  };

  return {
    rootsData,
    selectedRootPath: matchedEntry.path,
    diffMode: diffData?.mode || revSpec.mode || 'working',
    selectedCommit: revSpec.commit || '',
    diffData,
  };
}

async function renderIndexHtmlWithBoot(url) {
  const rawHtml = cachedAssets.get('index.html') || '';
  let bootState = null;
  try {
    bootState = await Promise.race([
      buildInitialBootState(url),
      new Promise((resolve) => setTimeout(() => resolve(null), 250)),
    ]);
  } catch {
    bootState = null;
  }

  let html = rawHtml;
  if (bootState) {
    const safeJson = JSON.stringify(bootState).replace(/</g, '\\u003c');
    const bootScript = `<script>window.__INITIAL_SC_BOOT__=${safeJson};</script>\n  <script src="/app.js"></script>`;
    html = rawHtml.replace('<script src="/app.js"></script>', bootScript);
  }
  return new HttpResponse(html, {
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  });
}

app.page('/', (url) => renderIndexHtmlWithBoot(url));
app.page('/fullscreen', (url) => renderIndexHtmlWithBoot(url));

for (const [route, [file, contentType]] of Object.entries(STATIC_ASSETS)) {
  const assetBody = cachedAssets.get(file) || '';
  app.api(
    route,
    () =>
      new HttpResponse(assetBody, {
        contentType,
        headers: { 'Cache-Control': 'no-store' },
      }),
    'GET'
  );
}

app.api(
  '/api/roots',
  async (data) => {
    const conversationId = String(data.conversationId || '').trim();
    return await buildRootsPayload(conversationId);
  },
  'GET'
);

app.api(
  '/api/diff',
  async (data) => {
    let targetPath = String(data.path || '').trim();
    if (!targetPath && data.repo) {
      const conversationId = String(data.conversationId || '').trim();
      const sessionState = await getSessionRepoState(conversationId);
      targetPath = resolveRepositoryFromQuery(
        data.repo,
        sessionState.repositories
      );
    }
    const hasExplicitRev =
      data.hasExplicitRev === undefined
        ? true
        : data.hasExplicitRev !== '0' && data.hasExplicitRev !== false;

    return await getRepositoryDiff(targetPath, {
      mode: data.mode || 'working',
      baseRef: data.baseRef || '',
      commit: data.commit || '',
      context: data.context ?? 3,
      targetFile: data.targetFile || '',
      targetLines: data.targetLines || '',
      hasExplicitRev,
    });
  },
  'GET'
);

app.api(
  '/api/file-lines',
  async (data) => {
    return await getRepositoryFileLines(data.path || '', {
      file: data.file || '',
      mode: data.mode || 'working',
      commit: data.commit || '',
    });
  },
  'GET'
);

app.api(
  '/api/refs',
  async (data) => {
    return await listRepositoryBaseRefs(data.path || '');
  },
  'GET'
);

app.api(
  '/api/base-ref',
  async (data) => {
    const conversationId = String(data.conversationId || '').trim();
    const targetPath = String(data.path || '').trim();
    const baseRef = String(data.baseRef || '').trim();
    if (!targetPath) {
      return new HttpResponse(JSON.stringify({ error: 'path is required' }), {
        status: 400,
        contentType: 'application/json; charset=utf-8',
      });
    }
    if (baseRef) {
      const check = await verifyGitCommitRef(targetPath, baseRef);
      if (!check.ok) {
        return new HttpResponse(
          JSON.stringify({ error: check.error || 'Invalid Git ref' }),
          {
            status: 400,
            contentType: 'application/json; charset=utf-8',
          }
        );
      }
    }
    let persisted = null;
    if (conversationId) {
      persisted = setSessionRepoBaseRef(conversationId, targetPath, baseRef);
    }
    invalidateRepositoryCaches(targetPath);
    const refsInfo = await listRepositoryBaseRefs(targetPath);
    return {
      ok: true,
      path: persisted?.path || targetPath,
      baseRef,
      effectiveBaseRef: baseRef || refsInfo.defaultBaseRef || 'HEAD',
      defaultBaseRef: refsInfo.defaultBaseRef || 'HEAD',
      baseRefOverridden: Boolean(baseRef),
    };
  },
  'POST'
);

app.api(
  '/api/stage',
  async (data) => {
    return await stageChanges(data.path || '', {
      paths: data.paths || (data.file ? [data.file] : []),
      all: Boolean(data.all),
    });
  },
  'POST'
);

app.api(
  '/api/unstage',
  async (data) => {
    return await unstageChanges(data.path || '', {
      paths: data.paths || (data.file ? [data.file] : []),
      all: Boolean(data.all),
    });
  },
  'POST'
);

app.api(
  '/api/discard',
  async (data) => {
    return await discardChanges(data.path || '', {
      paths: data.paths || (data.file ? [data.file] : []),
      all: Boolean(data.all),
    });
  },
  'POST'
);

app.api(
  '/api/commit',
  async (data) => {
    return await commitRepositoryChanges(data.path || '', {
      message: data.message || '',
      amend: Boolean(data.amend),
      stageAll: Boolean(data.stageAll),
    });
  },
  'POST'
);

app.api(
  '/api/send-review',
  async (data) => {
    const conversationId = String(data.conversationId || '').trim();
    const formatted = formatDiffReviewMessage({
      comments: Array.isArray(data.comments) ? data.comments : [],
      summaryNote: data.summaryNote || '',
      repositoryName: data.repositoryName || '',
      repositoryPath: data.repositoryPath || '',
    });
    if (!Boolean(data.dryRun)) {
      await app.sendMessage(conversationId, formatted.markdown, {
        title: formatted.title,
        projectId: data.projectId || app.config.projectId || '',
      });
    }
    return {
      ok: true,
      conversationId,
      title: formatted.title,
      markdown: formatted.markdown,
      commentCount: formatted.commentCount,
      fileCount: formatted.fileCount,
      anchors: formatted.anchors,
    };
  },
  'POST'
);

app.run();
