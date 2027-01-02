'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  buildIssueSignature,
  checkSource,
  extractChapterCandidates,
  normalizePages,
  renderReport,
  updateSourceState,
} = require('./run.js');

function cliResult(overrides = {}) {
  return {
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    error: null,
    ...overrides,
  };
}

test('extractChapterCandidates handles flat and grouped chapter maps', () => {
  assert.deepEqual(
    extractChapterCandidates({ '0': '放料', '1': '預告', '2': '001牢獄之災' }),
    [
      { id: '0', title: '放料' },
      { id: '1', title: '預告' },
      { id: '2', title: '001牢獄之災' },
    ],
  );
  assert.deepEqual(
    extractChapterCandidates({
      默认: { 'ep-uuid-1': '第一话', 'ep-uuid-2': '第二话' },
    }),
    [
      { id: 'ep-uuid-1', title: '第一话' },
      { id: 'ep-uuid-2', title: '第二话' },
    ],
  );
});

test('normalizePages accepts arrays, image objects, and protocol-relative URLs', () => {
  assert.deepEqual(normalizePages(['https://a.test/1.jpg']), ['https://a.test/1.jpg']);
  assert.deepEqual(normalizePages({ images: ['//cdn.test/1.jpg'] }), ['https://cdn.test/1.jpg']);
  assert.deepEqual(normalizePages({ images: [] }), []);
});

test('checkSource runs the full pages probe for baozi', async () => {
  const calls = [];
  const runCli = async (args) => {
    calls.push(args);
    if (args[0] === 'source' && args[1] === 'validate') return cliResult();
    if (args[0] === 'source' && args[1] === 'load') {
      return cliResult({ stdout: 'Loaded baozi (包子漫画) 1.1.9\n' });
    }
    if (args[1] === 'search') {
      return cliResult({
        stdout: JSON.stringify({ data: [{ id: 'dafengdagengren-chuyingshe', title: '大奉打更人' }] }),
      });
    }
    if (args[1] === 'info') {
      return cliResult({
        stdout: JSON.stringify({ data: { title: '大奉打更人', chapters: { '0': '放料', '2': '001' } } }),
      });
    }
    if (args[1] === 'pages') {
      return cliResult({
        stdout: JSON.stringify({ data: ['https://cdn.test/1.jpg', 'https://cdn.test/2.jpg'] }),
      });
    }
    throw new Error('unexpected args: ' + JSON.stringify(args));
  };

  const result = await checkSource(
    {
      key: 'baozi',
      name: '包子漫画',
      file: 'baozi.js',
      depth: 'pages',
      search: '大奉打更人',
      comicId: 'dafengdagengren-chuyingshe',
    },
    {
      runCli,
      rootDir: process.cwd(),
      checkImage: async () => ({ status: 200, contentType: 'image/webp' }),
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.version, '1.1.9');
  assert.ok(calls.some((args) => args[1] === 'pages' && args[2] === '--ep' && args[3] === '0'));
});

test('checkSource turns an empty search result into a search failure', async () => {
  const runCli = async (args) => {
    if (args[0] === 'source') return cliResult();
    if (args[1] === 'search') return cliResult({ stdout: JSON.stringify({ data: [] }) });
    throw new Error('unexpected args: ' + JSON.stringify(args));
  };
  const result = await checkSource(
    {
      key: 'copy_manga',
      file: 'copy_manga.js',
      depth: 'search',
      search: 'test',
    },
    { runCli, rootDir: process.cwd(), checkImage: async () => ({}) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'search');
  assert.match(result.error, /搜索结果为空/);
});

test('checkSource retries a failed CLI call once and reports the final error', async () => {
  let searchCalls = 0;
  const runCli = async (args) => {
    if (args[0] === 'source') return cliResult();
    if (args[1] === 'search') {
      searchCalls++;
      return cliResult({ code: 1, stderr: 'Invalid status code: 503' });
    }
    throw new Error('unexpected args: ' + JSON.stringify(args));
  };
  const result = await checkSource(
    {
      key: 'copy_manga',
      file: 'copy_manga.js',
      depth: 'search',
      search: 'test',
    },
    { runCli, rootDir: process.cwd(), checkImage: async () => ({}) },
  );
  assert.equal(searchCalls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'search');
  assert.match(result.error, /503/);
});

test('state requires two consecutive failures and resets after success', () => {
  const first = updateSourceState({}, { ok: false, stage: 'search', error: 'HTTP 503' }, 't1');
  assert.equal(first.status, 'suspected');
  assert.equal(first.consecutiveFailures, 1);
  assert.equal(first.firstFailureAt, 't1');

  const second = updateSourceState(first, { ok: false, stage: 'search', error: 'HTTP 503' }, 't2');
  assert.equal(second.status, 'broken');
  assert.equal(second.consecutiveFailures, 2);
  assert.equal(second.firstFailureAt, 't1');

  const recovered = updateSourceState(
    second,
    { ok: true, name: '拷贝漫画', version: '1.4.4' },
    't3',
  );
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.firstFailureAt, null);
  assert.equal(recovered.history.at(-1).ok, true);
});

test('issue signature only changes when the set of broken failures changes', () => {
  const broken = [
    { key: 'baozi', status: 'broken', stage: 'pages', error: 'HTTP 522' },
    { key: 'copy_manga', status: 'ok', stage: null, error: null },
  ];
  const same = [
    { key: 'baozi', status: 'broken', stage: 'pages', error: 'HTTP 522' },
    { key: 'copy_manga', status: 'suspect', stage: 'search', error: 'timeout' },
  ];
  const different = [
    { key: 'baozi', status: 'broken', stage: 'search', error: 'HTTP 522' },
  ];
  assert.equal(buildIssueSignature(broken), buildIssueSignature(same));
  assert.notEqual(buildIssueSignature(broken), buildIssueSignature(different));
});

test('report renders all statuses and a readable table', () => {
  const markdown = renderReport(
    [
      {
        key: 'baozi',
        name: '包子漫画',
        status: 'ok',
        version: '1.1.9',
        consecutiveFailures: 0,
        stage: null,
        error: null,
      },
      {
        key: 'copy_manga',
        name: '拷贝漫画',
        status: 'broken',
        version: '1.4.4',
        consecutiveFailures: 2,
        stage: 'search',
        error: 'HTTP 503',
      },
    ],
    '2027-01-02T00:00:00.000Z',
  );
  assert.match(markdown, /包子漫画/);
  assert.match(markdown, /连续失败：1/);
  assert.match(markdown, /copy_manga/);
});
