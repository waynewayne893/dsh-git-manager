import { fail } from './errors.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Public distribution example registry.
//
// This is the single source of truth for every repository the plugin is allowed
// to touch. The four entries below are generic examples only: replace them with
// your own repositories before using the write tools for real.
//
//   id              stable identifier used by every tool argument and audit row
//   label           human-readable label shown in tool results
//   repositoryGroup group id shared by all worktrees of one repository
//   commonRoot      repository-group root (the main checkout / parent of worktrees)
//   workspace       broad workspace directory that contains the group
//   origin          https origin URL; credentials must never be embedded
//   anchorCommit    root commit of the repository group (40 hex characters)
//   workspaces[]    one entry per Git worktree, with its bound branch
//   writePolicy     keep 'none' in the public distribution (read-only inspection)
//   freeze          advisory freeze marker surfaced by the proposal tools
//
// Write policies (frozen / feature-only / status-only) live in
// src/write-service.js and src/proposal.js; autonomous upload is enabled only by
// an explicit profile `autonomous.projects` entry in cordis.patch.yml.
// ---------------------------------------------------------------------------
const PROJECT_DATA = {
  'example-site': {
    id: 'example-site',
    label: 'Example Site',
    repositoryGroup: 'example-site',
    commonRoot: 'C:\\path\\to\\workspace\\example-site',
    workspace: 'C:\\path\\to\\workspace',
    origin: 'https://github.com/example-user/example-site.git',
    anchorCommit: '1111111111111111111111111111111111111111',
    writePolicy: 'none',
    freeze: true,
    note: 'Example multi-worktree site repository; replace with your own repository.',
    workspaces: [
      {
        id: 'main',
        label: 'main worktree',
        root: 'C:\\path\\to\\workspace\\example-site',
        branch: 'main',
      },
      {
        id: 'preview',
        label: 'preview worktree',
        root: 'C:\\path\\to\\workspace\\example-site-preview',
        branch: 'feature/preview',
      },
    ],
  },
  'example-app': {
    id: 'example-app',
    label: 'Example App',
    repositoryGroup: 'example-app',
    commonRoot: 'C:\\path\\to\\workspace\\example-app',
    workspace: 'C:\\path\\to\\workspace\\example-app',
    origin: 'https://github.com/example-user/example-app.git',
    anchorCommit: '2222222222222222222222222222222222222222',
    writePolicy: 'none',
    freeze: false,
    note: 'Example single-worktree application repository.',
    workspaces: [
      {
        id: 'main',
        label: 'main',
        root: 'C:\\path\\to\\workspace\\example-app',
        branch: 'main',
      },
    ],
  },
  'example-model': {
    id: 'example-model',
    label: 'Example Model',
    repositoryGroup: 'example-model',
    commonRoot: 'C:\\path\\to\\workspace\\example-model',
    workspace: 'C:\\path\\to\\workspace\\example-model',
    origin: 'https://github.com/example-user/example-model.git',
    anchorCommit: '3333333333333333333333333333333333333333',
    writePolicy: 'none',
    freeze: false,
    note: 'Example single-worktree model repository.',
    workspaces: [
      {
        id: 'main',
        label: 'main',
        root: 'C:\\path\\to\\workspace\\example-model',
        branch: 'main',
      },
    ],
  },
  'example-paper': {
    id: 'example-paper',
    label: 'Example Paper',
    repositoryGroup: 'example-paper',
    commonRoot: 'C:\\path\\to\\workspace\\example-paper',
    workspace: 'C:\\path\\to\\workspace\\example-paper',
    origin: 'https://github.com/example-user/example-paper.git',
    anchorCommit: '4444444444444444444444444444444444444444',
    writePolicy: 'none',
    freeze: false,
    note: 'Example paper repository; autonomous upload is hard-blocked for this project.',
    workspaces: [
      {
        id: 'main',
        label: 'main',
        root: 'C:\\path\\to\\workspace\\example-paper',
        branch: 'main',
      },
    ],
  },
};

export const PROJECTS = deepFreeze(PROJECT_DATA);
export const PROJECT_IDS = Object.freeze(Object.keys(PROJECTS));

export function getProject(projectId) {
  if (typeof projectId !== 'string' || !Object.hasOwn(PROJECTS, projectId)) {
    fail('UNKNOWN_PROJECT', `unknown projectId; expected one of: ${PROJECT_IDS.join(', ')}`);
  }
  return PROJECTS[projectId];
}

export function resolveWorkspace(projectId, workspaceId) {
  const project = getProject(projectId);
  if (project.workspaces.length === 1) {
    const workspace = project.workspaces[0];
    if (workspaceId !== undefined && workspaceId !== workspace.id) {
      fail('UNKNOWN_WORKSPACE', `unknown workspaceId for ${projectId}: ${workspaceId}`);
    }
    return { project, workspace };
  }

  if (workspaceId === undefined || workspaceId === null || workspaceId === '') {
    fail(
      'WORKSPACE_REQUIRED',
      `workspaceId is required for ${projectId}; expected one of: ${project.workspaces.map((w) => w.id).join(', ')}`,
    );
  }

  const workspace = project.workspaces.find((candidate) => candidate.id === workspaceId);
  if (!workspace) {
    fail('UNKNOWN_WORKSPACE', `unknown workspaceId for ${projectId}: ${workspaceId}`);
  }
  return { project, workspace };
}

export function listProjectSummaries() {
  return PROJECT_IDS.map((id) => {
    const project = PROJECTS[id];
    return {
      projectId: project.id,
      label: project.label,
      repositoryGroup: project.repositoryGroup,
      origin: project.origin,
      writePolicy: project.writePolicy,
      freeze: project.freeze,
      workspaces: project.workspaces.map((workspace) => ({
        workspaceId: workspace.id,
        label: workspace.label,
        branch: workspace.branch,
        root: workspace.root,
      })),
    };
  });
}
