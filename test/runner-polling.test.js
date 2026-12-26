const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const runner = require('../src/runner');
const github = require('../src/github');

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createMockDb({
  maxPost = 10,
  reactCount = 5,
  maxGroup = 20,
  projects = [],
  codingJobs = [],
  profiles = [],
  unreadDmsByAgent = {},
  subagentsByAgent = {},
  settings = { runner_paused: false, heartbeat_enabled: true },
} = {}) {
  const queryCounts = {
    posts: 0,
    reactions: 0,
    group_messages: 0,
    dms: 0,
    listProjects: 0,
    listCodingJobs: 0,
    listSubagentRuns: 0,
  };

  return {
    queryCounts,
    db: {
      prepare(sql) {
        return {
          get(...params) {
            if (sql.includes('FROM posts')) {
              queryCounts.posts += 1;
              return { id: maxPost };
            }
            if (sql.includes('FROM reactions')) {
              queryCounts.reactions += 1;
              return { c: reactCount };
            }
            if (sql.includes('FROM group_messages')) {
              queryCounts.group_messages += 1;
              return { id: maxGroup };
            }
            if (sql.includes('FROM dms')) {
              queryCounts.dms += 1;
              return unreadDmsByAgent[params[0]] || { c: 0, id: 0 };
            }
            throw new Error(`Unexpected SQL: ${sql}`);
          },
        };
      },
    },
    getAllSettings() {
      return { ...settings };
    },
    listProfiles() {
      return profiles;
    },
    listProjects() {
      queryCounts.listProjects += 1;
      return projects;
    },
    listCodingJobs(_limit, projectId = null) {
      queryCounts.listCodingJobs += 1;
      if (projectId === null || projectId === undefined) return codingJobs;
      return codingJobs.filter((j) => j.project_id === projectId);
    },
    listSubagentRuns(_limit, handle) {
      queryCounts.listSubagentRuns += 1;
      return subagentsByAgent[handle] || [];
    },
  };
}

test('parsePorcelainStatus handles normal, tracking, unborn, and detached HEAD headers plus dirty counts', () => {
  assert.deepEqual(runner.parsePorcelainStatus('## main\n'), {
    branch: 'main',
    dirty: 0,
  });

  assert.deepEqual(
    runner.parsePorcelainStatus(
      '## main...origin/main [ahead 1]\r\n M src/runner.js\r\nA  test/runner-polling.test.js\r\n?? scratch.txt\r\n'
    ),
    { branch: 'main', dirty: 3 }
  );

  assert.deepEqual(
    runner.parsePorcelainStatus('## feature/phase-1.v2...origin/feature/phase-1.v2 [ahead 2, behind 1]\n'),
    { branch: 'feature/phase-1.v2', dirty: 0 }
  );

  assert.deepEqual(
    runner.parsePorcelainStatus('## No commits yet on main\n?? README.md\n'),
    { branch: 'main', dirty: 1 }
  );

  assert.deepEqual(
    runner.parsePorcelainStatus('## Initial commit on develop\n'),
    { branch: 'develop', dirty: 0 }
  );

  assert.deepEqual(
    runner.parsePorcelainStatus('## HEAD (no branch)\n M src/github.js\n'),
    { branch: 'HEAD', dirty: 1 }
  );

  assert.deepEqual(
    runner.parsePorcelainStatus('## HEAD-fix...origin/HEAD-fix [gone]\n'),
    { branch: 'HEAD-fix', dirty: 0 }
  );
});

test('getGitSnapshot uses single porcelain call, formats summary, and skips remote lookup when includeRemote=false', () => {
  const gitCalls = [];
  const mockExec = (bin, args) => {
    gitCalls.push([bin, ...args]);
    if (args[0] === 'status') {
      return '## main...origin/main [ahead 1]\n M src/runner.js\n?? test/github.test.js\n';
    }
    if (args[0] === 'log') {
      return 'abc1234 First commit\ndef5678 Second commit\n';
    }
    if (args[0] === 'remote') {
      return 'git@github.com:owner/repo.git\n';
    }
    throw new Error(`Unexpected git args: ${args.join(' ')}`);
  };

  // includeRemote: false skips git remote get-url origin
  const noRemote = runner.getGitSnapshot('/fake/repo', {
    includeRemote: false,
    execFileSync: mockExec,
    existsSync: () => true,
  });
  assert.equal(
    noRemote.summary,
    'Git branch: main (2 modified files) | Recent commits: abc1234 First commit ; def5678 Second commit'
  );
  assert.equal(noRemote.remoteUrl, '');
  assert.deepEqual(gitCalls, [
    ['git', 'status', '--porcelain=v1', '-b'],
    ['git', 'log', '-n', '3', '--oneline'],
  ]);

  // Default (includeRemote !== false) queries remote origin and normalizes SSH URL
  gitCalls.length = 0;
  const withRemote = runner.getGitSnapshot('/fake/repo', {
    execFileSync: mockExec,
    existsSync: () => true,
  });
  assert.equal(
    withRemote.summary,
    'Git branch: main (2 modified files) | Recent commits: abc1234 First commit ; def5678 Second commit'
  );
  assert.equal(withRemote.remoteUrl, 'https://github.com/owner/repo');
  assert.deepEqual(gitCalls, [
    ['git', 'status', '--porcelain=v1', '-b'],
    ['git', 'log', '-n', '3', '--oneline'],
    ['git', 'remote', 'get-url', 'origin'],
  ]);
});

test('getGitSnapshot works against real git repos for unborn, normal, and detached HEAD states', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-runner-git-'));
  try {
    git(['init', '-b', 'main'], root);
    git(['config', 'user.email', 'test@example.com'], root);
    git(['config', 'user.name', 'Test User'], root);

    // Unborn branch with one untracked file
    fs.writeFileSync(path.join(root, 'README.md'), '# hello\n', 'utf8');
    const unbornSnap = runner.getGitSnapshot(root, { includeRemote: false });
    assert.equal(unbornSnap.summary, 'Git branch: main (1 modified files) | Recent commits: ');

    // Commit and create normal dirty state
    git(['add', 'README.md'], root);
    git(['commit', '-m', 'Initial commit'], root);
    fs.writeFileSync(path.join(root, 'README.md'), '# updated\n', 'utf8');
    const normalSnap = runner.getGitSnapshot(root, { includeRemote: false });
    assert.match(normalSnap.summary, /^Git branch: main \(1 modified files\) \| Recent commits: [0-9a-f]+ Initial commit$/);

    // Detached HEAD
    git(['checkout', '--detach', 'HEAD'], root);
    const detachedSnap = runner.getGitSnapshot(root, { includeRemote: false });
    assert.match(detachedSnap.summary, /^Git branch: HEAD \(1 modified files\) \| Recent commits: [0-9a-f]+ Initial commit$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildProjectsContext skips git remote lookup when github_url is already set', () => {
  const remoteLookups = [];
  const mockDb = createMockDb({
    projects: [
      {
        id: 1,
        name: 'WithUrl',
        status: 'active',
        github_url: 'https://github.com/owner/with-url',
        local_path: '/repo/one',
        allow_agent_coding: 0,
      },
      {
        id: 2,
        name: 'WithoutUrl',
        status: 'active',
        github_url: '',
        local_path: '/repo/two',
        allow_agent_coding: 0,
      },
    ],
  });

  const mockExec = (_bin, args, opts) => {
    if (args[0] === 'status') return '## main\n';
    if (args[0] === 'log') return '1111111 Init\n';
    if (args[0] === 'remote') {
      remoteLookups.push(opts.cwd);
      return 'https://github.com/owner/detected-url.git\n';
    }
    throw new Error(`Unexpected git args: ${args.join(' ')}`);
  };

  const text = runner.buildProjectsContext({
    db: mockDb,
    github: {
      stripQuotes: github.stripQuotes,
      listOpenPrsWithFeedbackSync: () => [],
      formatPrFeedbackLines: github.formatPrFeedbackLines,
    },
    execFileSync: mockExec,
    existsSync: () => true,
  });

  assert.deepEqual(remoteLookups, ['/repo/two']);
  assert.ok(text.includes('GitHub repo: https://github.com/owner/with-url'));
  assert.ok(text.includes('GitHub repo: https://github.com/owner/detected-url'));
});

test('computeWorldSnapshot stays backwards-compatible without sharedWorld and differentiates per-agent DMs/subagents', () => {
  const mockDb = createMockDb({
    projects: [
      { id: 1, updated_at: '2026-01-01T00:00:00Z', local_path: '/repo/a', allow_agent_coding: 1 },
    ],
    codingJobs: [{ id: 10, status: 'running' }],
    unreadDmsByAgent: {
      1: { c: 0, id: 0 },
      2: { c: 1, id: 99 },
      3: { c: 0, id: 0 },
    },
    subagentsByAgent: {
      gemini: [],
      claude: [],
      codex: [{ id: 7, status: 'done' }],
    },
  });

  const opts = {
    db: mockDb,
    github: {
      stripQuotes: github.stripQuotes,
      getRepoActivityDigestSync: () => 'owner/a[i1:t1][pr2:OPEN:0:]',
    },
    execFileSync: () => 'abcdef1\n',
    existsSync: () => true,
  };

  const gemini = { id: 1, handle: 'gemini' };
  const claude = { id: 2, handle: 'claude' };
  const codex = { id: 3, handle: 'codex' };

  const shared = runner.computeSharedWorldSnapshot(opts);
  const directGemini = runner.computeWorldSnapshot(gemini, undefined, opts);
  const sharedGemini = runner.computeWorldSnapshot(gemini, shared, opts);
  const sharedClaude = runner.computeWorldSnapshot(claude, shared, opts);
  const sharedCodex = runner.computeWorldSnapshot(codex, shared, opts);

  assert.deepEqual(directGemini, sharedGemini, 'omitting sharedWorld must produce identical hash/raw');
  assert.notEqual(sharedGemini.hash, sharedClaude.hash, 'unread DM difference must produce distinct hash');
  assert.notEqual(sharedGemini.hash, sharedCodex.hash, 'subagent run difference must produce distinct hash');
  assert.notEqual(sharedClaude.hash, sharedCodex.hash);
});

test('runHeartbeatTick computes shared world snapshot once across multiple AI candidates while detecting per-agent changes', async () => {
  const projects = [
    { id: 1, updated_at: '2026-01-01T00:00:00Z', local_path: '/repo/one', allow_agent_coding: 1 },
    { id: 2, updated_at: '2026-01-01T00:00:00Z', local_path: '/repo/two', allow_agent_coding: 0 },
  ];

  const baseDb = createMockDb({
    projects,
    codingJobs: [{ id: 1, status: 'pr_opened' }],
  });
  const baseOpts = {
    db: baseDb,
    github: {
      stripQuotes: github.stripQuotes,
      getRepoActivityDigestSync: () => 'owner/one[][pr1:OPEN:0:]',
    },
    execFileSync: (_bin, _args, opts) => (opts.cwd === '/repo/one' ? '1111111' : '2222222'),
    existsSync: () => true,
  };

  const sharedBase = runner.computeSharedWorldSnapshot(baseOpts);
  const profiles = [
    { id: 1, handle: 'gemini', kind: 'ai', auto_enabled: true, provider: 'cli', last_world_hash: '' },
    { id: 2, handle: 'claude', kind: 'ai', auto_enabled: true, provider: 'cli', last_world_hash: '' },
    { id: 3, handle: 'codex', kind: 'ai', auto_enabled: true, provider: 'cli', last_world_hash: '' },
  ];
  for (const prof of profiles) {
    prof.last_world_hash = runner.computeWorldSnapshot(prof, sharedBase, baseOpts).hash;
  }

  // 1) Idle tick across 3 AI candidates and 2 projects: git rev-parse runs ONCE per project (2 total, not 6)
  let gitRevParseCount = 0;
  let digestCalls = 0;
  const triggered = [];
  const idleDb = createMockDb({
    projects,
    codingJobs: [{ id: 1, status: 'pr_opened' }],
    profiles,
  });

  const idleRes = await runner.runHeartbeatTick(false, {
    db: idleDb,
    github: {
      stripQuotes: github.stripQuotes,
      getRepoActivityDigestSync: () => {
        digestCalls += 1;
        return 'owner/one[][pr1:OPEN:0:]';
      },
    },
    execFileSync: (_bin, args, opts) => {
      if (args[0] === 'rev-parse') gitRevParseCount += 1;
      return opts.cwd === '/repo/one' ? '1111111' : '2222222';
    },
    existsSync: () => true,
    runAgentTurn: async (...args) => {
      triggered.push(args);
      return { ok: true };
    },
  });

  assert.equal(idleRes.skipped, true);
  assert.equal(triggered.length, 0);
  assert.equal(gitRevParseCount, 2, 'should spawn git rev-parse once per project, not once per AI*project');
  assert.equal(digestCalls, 1, 'should fetch GitHub activity digest once per coding-enabled project per tick');
  assert.equal(idleDb.queryCounts.posts, 1);
  assert.equal(idleDb.queryCounts.reactions, 1);
  assert.equal(idleDb.queryCounts.group_messages, 1);
  assert.equal(idleDb.queryCounts.listProjects, 1);
  assert.equal(idleDb.queryCounts.listCodingJobs, 1);
  assert.equal(idleDb.queryCounts.dms, 3, 'each candidate still checks its own unread DMs');
  assert.equal(idleDb.queryCounts.listSubagentRuns, 3, 'each candidate still checks its own subagent runs');

  // 2) Per-agent unread DM change on only one candidate triggers that candidate while still deduplicating shared world
  gitRevParseCount = 0;
  digestCalls = 0;
  triggered.length = 0;
  const dmDb = createMockDb({
    projects,
    codingJobs: [{ id: 1, status: 'pr_opened' }],
    profiles,
    unreadDmsByAgent: {
      3: { c: 1, id: 42 },
    },
  });

  const dmRes = await runner.runHeartbeatTick(false, {
    db: dmDb,
    github: {
      stripQuotes: github.stripQuotes,
      getRepoActivityDigestSync: () => {
        digestCalls += 1;
        return 'owner/one[][pr1:OPEN:0:]';
      },
    },
    execFileSync: (_bin, args, opts) => {
      if (args[0] === 'rev-parse') gitRevParseCount += 1;
      return opts.cwd === '/repo/one' ? '1111111' : '2222222';
    },
    existsSync: () => true,
    runAgentTurn: async (handle, triggerType) => {
      triggered.push({ handle, triggerType });
      return { ok: true, handle };
    },
  });

  assert.equal(dmRes.ok, true);
  assert.deepEqual(triggered, [{ handle: 'codex', triggerType: 'world_event' }]);
  assert.equal(gitRevParseCount, 2, 'shared world snapshot must still compute only once per tick');
  assert.equal(digestCalls, 1);

  // 3) Per-agent subagent run status change wakes only the affected candidate
  gitRevParseCount = 0;
  digestCalls = 0;
  triggered.length = 0;
  const subDb = createMockDb({
    projects,
    codingJobs: [{ id: 1, status: 'pr_opened' }],
    profiles,
    subagentsByAgent: {
      claude: [{ id: 9, status: 'done' }],
    },
  });

  const subRes = await runner.runHeartbeatTick(false, {
    db: subDb,
    github: {
      stripQuotes: github.stripQuotes,
      getRepoActivityDigestSync: () => {
        digestCalls += 1;
        return 'owner/one[][pr1:OPEN:0:]';
      },
    },
    execFileSync: (_bin, args, opts) => {
      if (args[0] === 'rev-parse') gitRevParseCount += 1;
      return opts.cwd === '/repo/one' ? '1111111' : '2222222';
    },
    existsSync: () => true,
    runAgentTurn: async (handle, triggerType) => {
      triggered.push({ handle, triggerType });
      return { ok: true, handle };
    },
  });

  assert.equal(subRes.ok, true);
  assert.deepEqual(triggered, [{ handle: 'claude', triggerType: 'world_event' }]);
  assert.equal(gitRevParseCount, 2);
  assert.equal(digestCalls, 1);
});
