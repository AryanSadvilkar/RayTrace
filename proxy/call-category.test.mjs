import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CATEGORIES,
  CATEGORY_VERSION,
  UNSURE,
  callCategory,
  categoryKey,
  categoryRequests,
  categoryResolver,
  combineCategory,
  shellCategory,
} from './call-category.mjs';

test('exports expected category constants', () => {
  assert.equal(CATEGORY_VERSION, 1);
  assert.equal(UNSURE, 'unsure');
  assert.deepEqual(CATEGORIES, [
    'read', 'search', 'write', 'edit', 'delete', 'run',
    'test', 'build', 'git', 'web', 'plan', 'delegate',
  ]);
});

test('callCategory classifies named tools, MCP tools, editors and patches', () => {
  const cases = [
    ['Read', '{}', 'read'],
    ['NotebookRead', '{}', 'read'],
    ['view_image', '{}', 'read'],
    ['read_file', '{}', 'read'],
    ['Grep', '{}', 'search'],
    ['Glob', '{}', 'search'],
    ['LS', '{}', 'search'],
    ['list_dir', '{}', 'search'],
    ['list_files', '{}', 'search'],
    ['grep_files', '{}', 'search'],
    ['search_files', '{}', 'search'],
    ['Write', '{}', 'write'],
    ['write_file', '{}', 'write'],
    ['Edit', '{}', 'edit'],
    ['MultiEdit', '{}', 'edit'],
    ['NotebookEdit', '{}', 'edit'],
    ['edit_file', '{}', 'edit'],
    ['BashOutput', '{}', 'run'],
    ['KillShell', '{}', 'run'],
    ['KillBash', '{}', 'run'],
    ['write_stdin', '{}', 'run'],
    ['WebFetch', '{}', 'web'],
    ['WebSearch', '{}', 'web'],
    ['web_search', '{}', 'web'],
    ['TodoWrite', '{}', 'plan'],
    ['TodoRead', '{}', 'plan'],
    ['AskUserQuestion', '{}', 'plan'],
    ['ExitPlanMode', '{}', 'plan'],
    ['EnterPlanMode', '{}', 'plan'],
    ['ToolSearch', '{}', 'plan'],
    ['update_plan', '{}', 'plan'],
    ['Task', '{}', 'delegate'],
    ['Agent', '{}', 'delegate'],
    ['Skill', '{}', 'delegate'],
    ['SlashCommand', '{}', 'delegate'],
    ['mcp__github__list_issues', '{}', 'delegate'],
  ];
  for (const [name, args, expected] of cases) {
    assert.deepEqual(callCategory(name, args), { category: expected, source: 'rule', command: null }, name);
  }

  assert.deepEqual(callCategory('apply_patch', '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch'),
    { category: 'write', source: 'rule', command: null });
  assert.deepEqual(callCategory('apply_patch', '*** Begin Patch\n*** Update File: a.txt\n*** End Patch'),
    { category: 'edit', source: 'rule', command: null });
  assert.deepEqual(callCategory('apply_patch', '*** Begin Patch\n*** Add File: a.txt\n*** Delete File: b.txt\n*** End Patch'),
    { category: 'delete', source: 'rule', command: null });
  assert.deepEqual(callCategory('apply_patch', { patch: '*** Begin Patch\n*** Update File: a\n*** Move to: b\n*** End Patch' }),
    { category: 'delete', source: 'rule', command: null });

  assert.deepEqual(callCategory('str_replace_editor', { command: 'view' }), { category: 'read', source: 'rule', command: null });
  assert.deepEqual(callCategory('text_editor', JSON.stringify(JSON.stringify({ command: 'create' }))),
    { category: 'write', source: 'rule', command: null });
  assert.deepEqual(callCategory('str_replace_based_edit_tool', { command: 'str_replace' }),
    { category: 'edit', source: 'rule', command: null });
});

test('callCategory unwraps shell tool arguments, handles double-encoded JSON and detects vague commands', () => {
  assert.deepEqual(callCategory('bash', JSON.stringify(JSON.stringify({ cmd: 'cat README.md' }))),
    { category: 'read', source: 'rule', command: null });
  assert.deepEqual(callCategory('EXEC_COMMAND', { command: ['/bin/bash', '-lc', 'npm test'] }),
    { category: 'test', source: 'rule', command: null });
  assert.deepEqual(callCategory('shell', { script: ['node', 'server.mjs'] }),
    { category: 'run', source: 'rule', command: null });
  assert.deepEqual(callCategory('Bash', 'git status'),
    { category: 'git', source: 'rule', command: null });
  assert.deepEqual(callCategory('bash', { cmd: 'cd app && apply_patch <<\'EOF\'\n*** Begin Patch\n*** Add File: x.js\n*** End Patch\nEOF' }),
    { category: 'write', source: 'rule', command: null });
  assert.deepEqual(callCategory('bash', { cmd: 'echo "*** Begin Patch"' }),
    { category: 'run', source: 'rule', command: null });

  assert.deepEqual(callCategory('exec_command', { cmd: 'custom-binary --flag' }),
    { category: null, source: null, command: 'custom-binary --flag' });

  for (const [name, args] of [
    [null, null],
    ['', ''],
    ['unknown_tool', 'not json'],
    ['unknown_tool', { path: 'x.txt' }],
    ['bash', {}],
    ['bash', { cmd: '   ' }],
  ]) {
    assert.deepEqual(callCategory(name, args), { category: UNSURE, source: 'rule', command: null });
  }
});

test('shellCategory resolves priorities, redirects, quotes, heredocs and compound lines', () => {
  assert.equal(shellCategory(''), UNSURE);
  assert.equal(shellCategory(null), UNSURE);
  assert.equal(shellCategory('   \n  '), UNSURE);

  // Quiet setup commands count as a run when there is at least one part.
  assert.equal(shellCategory('cd app && export NODE_ENV=test && echo ready'), 'run');
  assert.equal(shellCategory('terraform --version'), 'run');
  assert.equal(shellCategory('command -v node'), 'run');

  // Priority ordering: delete > edit > write > git > build > test > web > run > search > read.
  assert.equal(shellCategory('cd app && cat x && rm y'), 'delete');
  assert.equal(shellCategory('my-unknown-cli && rm -f tmp.txt'), 'delete');
  assert.equal(shellCategory('cat a | grep foo > out.txt'), 'write');
  assert.equal(shellCategory('cat a >> log.txt'), 'edit');
  assert.equal(shellCategory('echo ok > /dev/null 2>&1'), 'run');
  assert.equal(shellCategory('git status && npm run build'), 'git');
  assert.equal(shellCategory('npm run build && npm test'), 'build');
  assert.equal(shellCategory('curl -s https://example.com | jq .'), 'web');
  assert.equal(shellCategory('grep -rn foo . | head -n 5'), 'search');

  // Quotes, escaped separators, command substitution, backgrounding and heredocs.
  assert.equal(shellCategory('echo "a && rm -rf /"'), 'run');
  assert.equal(shellCategory('echo $(cat version.txt)'), 'read');
  assert.equal(shellCategory('echo `git rev-parse HEAD`'), 'git');
  assert.equal(shellCategory('npm test & ls'), 'test');
  assert.equal(shellCategory('cat <<\'EOF\'\nrm -rf /\nEOF'), 'read');
  assert.equal(shellCategory('cat <<EOF\nrm -rf /'), 'read');
});

test('shellCategory classifies prefixes, wrappers and ecosystem tools accurately', () => {
  assert.equal(shellCategory('FOO=1 sudo nice env timeout 30 cat a.txt'), 'read');
  assert.equal(shellCategory('xargs -n 1 rm'), 'delete');
  assert.equal(shellCategory('find . -name "*.mjs" | xargs'), 'search');
  assert.equal(shellCategory('bash -c "git diff"'), 'git');
  assert.equal(shellCategory('bash'), 'run');
  assert.equal(shellCategory('eval "rm -f a"'), 'delete');
  assert.equal(shellCategory('eval'), 'run');

  assert.equal(shellCategory('python3 -m pytest tests/'), 'test');
  assert.equal(shellCategory('python -m unittest discover'), 'test');
  assert.equal(shellCategory('python -m venv .venv'), 'build');
  assert.equal(shellCategory('python3 -m http.server 8000'), 'run');
  assert.equal(shellCategory('python script.py'), 'run');

  assert.equal(shellCategory('npx -y vitest run'), 'test');
  assert.equal(shellCategory('bunx -p typescript tsc --noEmit'), 'test');
  assert.equal(shellCategory('npx'), null);

  assert.equal(shellCategory('git grep TODO'), 'search');
  assert.equal(shellCategory('git ls-files'), 'search');
  assert.equal(shellCategory('git commit -m "init"'), 'git');

  assert.equal(shellCategory('find . -type f'), 'search');
  assert.equal(shellCategory('find . -name "*.tmp" -delete'), 'delete');
  assert.equal(shellCategory('find . -exec rm {} +'), 'delete');
  assert.equal(shellCategory('find . -exec echo {} +'), 'search');

  assert.equal(shellCategory('sed -n "1,5p" file.txt'), 'read');
  assert.equal(shellCategory('sed -i "s/a/b/" file.txt'), 'edit');
  assert.equal(shellCategory('perl -e "print 1"'), 'run');
  assert.equal(shellCategory('perl -pi -e "s/a/b/" file.txt'), 'edit');
  assert.equal(shellCategory('tee out.txt'), 'write');
  assert.equal(shellCategory('tee -a out.txt'), 'edit');
  assert.equal(shellCategory('tar -tf archive.tar'), 'read');
  assert.equal(shellCategory('tar -xzf archive.tar.gz'), 'write');

  assert.equal(shellCategory('prettier --check .'), 'test');
  assert.equal(shellCategory('prettier --write .'), 'edit');
  assert.equal(shellCategory('eslint src/'), 'test');
  assert.equal(shellCategory('eslint --fix src/'), 'edit');
  assert.equal(shellCategory('black --check .'), 'test');
  assert.equal(shellCategory('rustfmt src/main.rs'), 'edit');
  assert.equal(shellCategory('gofmt -l .'), 'test');
  assert.equal(shellCategory('gofmt -w .'), 'edit');
  assert.equal(shellCategory('ruff check .'), 'test');
  assert.equal(shellCategory('ruff check --fix .'), 'edit');
  assert.equal(shellCategory('ruff format .'), 'edit');
  assert.equal(shellCategory('ruff format --check .'), 'test');
  assert.equal(shellCategory('playwright test'), 'test');
  assert.equal(shellCategory('playwright install'), 'build');
  assert.equal(shellCategory('playwright open'), null);
  assert.equal(shellCategory('node --test proxy/call-category.test.mjs'), 'test');
  assert.equal(shellCategory('node proxy/index.mjs'), 'run');
  assert.equal(shellCategory('deno check main.ts'), 'test');
  assert.equal(shellCategory('deno fmt'), 'edit');
  assert.equal(shellCategory('deno install'), 'build');
  assert.equal(shellCategory('deno run app.ts'), 'run');

  assert.equal(shellCategory('yarn'), 'build');
  assert.equal(shellCategory('npm'), null);
  assert.equal(shellCategory('npm t'), 'test');
  assert.equal(shellCategory('npm start'), 'run');
  assert.equal(shellCategory('npm run format'), 'edit');
  assert.equal(shellCategory('npm run build'), 'build');
  assert.equal(shellCategory('npm run dev'), 'run');
  assert.equal(shellCategory('npm run clean'), 'delete');
  assert.equal(shellCategory('npm run scripts/seed.js'), 'run');
  assert.equal(shellCategory('npm run custom-task'), null);
  assert.equal(shellCategory('pnpm dlx prettier -w .'), 'edit');
  assert.equal(shellCategory('npm ci'), 'build');
  assert.equal(shellCategory('bun ./dev.ts'), 'run');
  assert.equal(shellCategory('yarn build'), 'build');
  assert.equal(shellCategory('npm build'), null);

  assert.equal(shellCategory('pip install pytest'), 'build');
  assert.equal(shellCategory('pip3 list'), 'read');
  assert.equal(shellCategory('pip debug'), null);
  assert.equal(shellCategory('uv run pytest'), 'test');
  assert.equal(shellCategory('uv venv'), 'build');
  assert.equal(shellCategory('brew install jq'), 'build');
  assert.equal(shellCategory('brew search jq'), 'search');

  assert.equal(shellCategory('cargo clippy'), 'test');
  assert.equal(shellCategory('cargo fmt --check'), 'test');
  assert.equal(shellCategory('cargo fmt'), 'edit');
  assert.equal(shellCategory('cargo build'), 'build');
  assert.equal(shellCategory('cargo run'), 'run');
  assert.equal(shellCategory('cargo metadata'), null);

  assert.equal(shellCategory('go vet ./...'), 'test');
  assert.equal(shellCategory('go build ./...'), 'build');
  assert.equal(shellCategory('go run .'), 'run');
  assert.equal(shellCategory('go fmt ./...'), 'edit');
  assert.equal(shellCategory('go env'), null);

  assert.equal(shellCategory('mvn verify'), 'test');
  assert.equal(shellCategory('gradlew assemble'), 'build');
  assert.equal(shellCategory('dotnet test'), 'test');
  assert.equal(shellCategory('dotnet publish'), 'build');
  assert.equal(shellCategory('dotnet run'), 'run');
  assert.equal(shellCategory('vite build'), 'build');
  assert.equal(shellCategory('next lint'), 'test');
  assert.equal(shellCategory('next dev'), 'run');
  assert.equal(shellCategory('make'), 'build');
  assert.equal(shellCategory('make test'), 'test');
  assert.equal(shellCategory('make unknown-target'), null);

  assert.equal(shellCategory('docker compose up'), 'run');
  assert.equal(shellCategory('docker build .'), 'build');
  assert.equal(shellCategory('docker push img:latest'), 'web');
  assert.equal(shellCategory('docker rmi img:latest'), 'delete');
  assert.equal(shellCategory('docker ps'), null);

  assert.equal(shellCategory('./scripts/check.sh'), 'run');
  assert.equal(shellCategory('unknown-tool --arg'), null);
});

test('categoryKey and categoryRequests normalize, clip and reverse option order', () => {
  const keyA = categoryKey('  echo   hi  ', 'jev-1');
  const keyB = categoryKey('echo hi', 'jev-1');
  const keyOtherModel = categoryKey('echo hi', 'jev-2');
  assert.equal(keyA, keyB);
  assert.notEqual(keyA, keyOtherModel);
  assert.match(keyA, /^[0-9a-f]{64}$/);

  const longCmd = 'x'.repeat(700);
  const [forward, reversed] = categoryRequests(longCmd);
  assert.equal(forward.state.command.length, 600);
  assert.ok(forward.state.command.endsWith('…'));
  assert.deepEqual(forward.state, reversed.state);
  const forwardKeys = Object.keys(forward.questions.category.criteria);
  const reversedKeys = Object.keys(reversed.questions.category.criteria);
  assert.deepEqual(reversedKeys, [...forwardKeys].reverse());
  assert.ok(forwardKeys.includes('other'));
  assert.ok(!forwardKeys.includes('plan'));
  assert.ok(!forwardKeys.includes('delegate'));
});

test('combineCategory averages probabilities and flags disagreement, low confidence or unsure choices', () => {
  assert.deepEqual(combineCategory([]), {
    category: UNSURE,
    probability: null,
    confidence: null,
    unsure_reason: 'Jev returned no probabilities.',
  });

  const agreed = combineCategory([
    { answers: { category: { choice: 'build', probabilities: { build: 0.9, run: 0.1 }, confidence: 0.8 } } },
    { answers: { category: { choice: 'build', probabilities: { build: 0.7, run: 0.3 }, confidence: 1.0 } } },
  ]);
  assert.equal(agreed.category, 'build');
  assert.ok(Math.abs(agreed.probability - 0.8) < 1e-9);
  assert.ok(Math.abs(agreed.confidence - 0.9) < 1e-9);
  assert.equal(agreed.unsure_reason, null);

  const disagreed = combineCategory([
    { answers: { category: { choice: 'build', probabilities: { build: 0.8, run: 0.2 }, confidence: 0.9 } } },
    { answers: { category: { choice: 'run', probabilities: { build: 0.6, run: 0.4 }, confidence: 0.9 } } },
  ]);
  assert.equal(disagreed.category, UNSURE);
  assert.match(disagreed.unsure_reason, /reordered/);

  const other = combineCategory([
    { answers: { category: { choice: 'other', probabilities: { other: 0.9, run: 0.1 }, confidence: 0.9 } } },
    { answers: { category: { choice: 'other', probabilities: { other: 0.9, run: 0.1 }, confidence: 0.9 } } },
  ]);
  assert.equal(other.category, UNSURE);
  assert.match(other.unsure_reason, /does not say/);

  const weak = combineCategory([
    { answers: { category: { choice: 'build', probabilities: { build: 0.4, run: 0.3, test: 0.3 }, confidence: 0.9 } } },
    { answers: { category: { choice: 'build', probabilities: { build: 0.4, run: 0.3, test: 0.3 }, confidence: 0.9 } } },
  ]);
  assert.equal(weak.category, UNSURE);
  assert.match(weak.unsure_reason, /stands out/);

  const lowConfidence = combineCategory([
    { answers: { category: { choice: 'build', probabilities: { build: 0.95, run: 0.05 }, confidence: 0.3 } } },
    { answers: { category: { choice: 'build', probabilities: { build: 0.95, run: 0.05 }, confidence: 0.4 } } },
  ]);
  assert.equal(lowConfidence.category, UNSURE);
  assert.match(lowConfidence.unsure_reason, /low confidence/);
});

test('categoryResolver resolves open calls via store, deduplicates Jev calls and respects disabled config', async () => {
  const disabledResolve = categoryResolver({ config: { enabled: false }, ask: () => { throw new Error('should not run'); } });
  const disabledTraces = [{ callVerifications: [{ category: null, category_command: 'custom-tool' }] }];
  await disabledResolve(disabledTraces);
  assert.equal(disabledTraces[0].callVerifications[0].category, UNSURE);
  assert.equal(disabledTraces[0].callVerifications[0].category_source, 'rule');
  assert.equal('category_command' in disabledTraces[0].callVerifications[0], false);

  let asked = 0;
  const saved = new Map();
  let settledCount = 0;
  const resolve = categoryResolver({
    config: { enabled: true, model: 'jev-test' },
    ask: async () => {
      asked += 1;
      return {
        model: 'jev-test',
        answers: { category: { choice: 'build', probabilities: { build: 0.9, run: 0.1 }, confidence: 0.95 } },
      };
    },
  });

  // Pre-populated store entry avoids calling ask.
  saved.set(categoryKey('cached-cmd', 'jev-test'), { category: 'test' });
  const batch = [
    { callVerifications: [{ category: null, category_command: 'cached-cmd' }, { category: null, category_command: 'custom-a' }] },
    { callVerifications: [{ category: null, category_command: 'custom-a' }, { category: 'read', category_command: null }] },
  ];
  await resolve(batch, {
    scope: 'org-1',
    get: async (key) => saved.get(key) ?? null,
    put: async (key, _model, value) => { saved.set(key, value); },
    onSettled: () => { settledCount += 1; },
  });

  assert.equal(asked, 2); // forward + reversed once for 'custom-a'
  assert.equal(settledCount, 1);
  assert.equal(batch[0].callVerifications[0].category, 'test');
  assert.equal(batch[0].callVerifications[1].category, 'build');
  assert.equal(batch[1].callVerifications[0].category, 'build');
  assert.equal(batch[1].callVerifications[0].category_source, 'jev');
  assert.equal(batch[1].callVerifications[1].category, 'read');

  // Second read hits in-memory settled cache without touching get or ask.
  const second = [{ callVerifications: [{ category: null, category_command: 'custom-a' }] }];
  await resolve(second, {
    scope: 'org-1',
    get: async () => { throw new Error('should hit settled cache'); },
    put: async () => { throw new Error('should hit settled cache'); },
  });
  assert.equal(second[0].callVerifications[0].category, 'build');
});

test('categoryResolver handles failures, retry backoff, waitMs timeout and maxPending per scope', async () => {
  let askCount = 0;
  const origError = console.error;
  console.error = () => {};
  try {
    const resolveFail = categoryResolver({
      config: { enabled: true, model: 'jev-test' },
      retryMs: 60_000,
      ask: async () => { askCount += 1; throw new Error('jev down'); },
    });
    const t1 = [{ callVerifications: [{ category: null, category_command: 'flaky-cmd' }] }];
    await resolveFail(t1, { get: async () => { throw new Error('db hiccup'); }, put: async () => {} });
    assert.equal(t1[0].callVerifications[0].category, UNSURE);
    assert.equal(t1[0].callVerifications[0].category_source, 'rule');
    const firstAskCount = askCount;

    // Within retryMs, Jev is not queried again.
    const t2 = [{ callVerifications: [{ category: null, category_command: 'flaky-cmd' }] }];
    await resolveFail(t2, { get: async () => null, put: async () => {} });
    assert.equal(t2[0].callVerifications[0].category, UNSURE);
    assert.equal(askCount, firstAskCount);
  } finally {
    console.error = origError;
  }

  // waitMs timeout leaves slow call open until settled, and maxPending bounds concurrency per scope.
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const pendingCmds = [];
  let settled = 0;
  const resolveBounded = categoryResolver({
    config: { enabled: true, model: 'jev-test' },
    waitMs: 10,
    maxPending: 1,
    ask: async (req) => {
      pendingCmds.push(req.state.command);
      await slowGate;
      return { answers: { category: { choice: 'run', probabilities: { run: 0.9 }, confidence: 0.9 } } };
    },
  });

  const timedOut = [{ callVerifications: [
    { category: null, category_command: 'slow-1' },
    { category: null, category_command: 'slow-2' },
  ] }];
  await resolveBounded(timedOut, {
    scope: 's1',
    get: async () => null,
    put: async () => {},
    onSettled: () => { settled += 1; },
  });
  // Only slow-1 started in scope s1 because maxPending=1, and timed out before settling.
  assert.deepEqual(pendingCmds, ['slow-1', 'slow-1']);
  assert.equal(timedOut[0].callVerifications[0].category, null);
  assert.equal(timedOut[0].callVerifications[1].category, null);

  releaseSlow();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, 1);

  const followUp = [{ callVerifications: [{ category: null, category_command: 'slow-1' }] }];
  await resolveBounded(followUp, { scope: 's1', get: async () => null, put: async () => {} });
  assert.equal(followUp[0].callVerifications[0].category, 'run');
});
