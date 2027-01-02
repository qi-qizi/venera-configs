'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { compareVersions, parseVersion, runAgentLoop } = require('./run.js');
const { selectSource } = require('./select.js');

test('version parsing and semver ordering', () => {
  assert.equal(parseVersion('class X {\n  version = "1.2.3"\n}'), '1.2.3');
  assert.equal(parseVersion("version = '2.0.0';"), '2.0.0');
  assert.equal(parseVersion('// version = "9.9.9"'), null);
  assert.equal(compareVersions('1.4.5', '1.4.4'), 1);
  assert.equal(compareVersions('1.4.4', '1.4.4'), 0);
  assert.equal(compareVersions('1.3.9', '1.4.0'), -1);
});

test('selectSource picks the first broken source and respects open repair PRs', () => {
  const probes = {
    sources: [
      { key: 'baozi', name: '包子漫画' },
      { key: 'copy_manga', name: '拷贝漫画' },
    ],
  };
  const state = {
    sources: {
      baozi: { status: 'broken', firstFailureAt: '2027-01-02T00:00:00Z' },
      copy_manga: { status: 'broken', firstFailureAt: '2027-01-01T00:00:00Z' },
    },
  };
  assert.equal(selectSource({ state, probes }).key, 'copy_manga');
  assert.equal(
    selectSource({ state, probes, openPrs: [{ headRefName: 'auto-repair/copy_manga-123' }] }).key,
    'baozi',
  );
  assert.equal(
    selectSource({ state, probes, openPrs: [{ headRefName: 'auto-repair/copy_manga-123' }, { headRefName: 'auto-repair/baozi-124' }] }).key,
    '',
  );
});

test('selectSource supports manual diagnostics and rejects unknown keys', () => {
  const probes = { sources: [{ key: 'baozi', name: '包子漫画' }] };
  const selected = selectSource({ state: { sources: {} }, probes, inputKey: 'baozi' });
  assert.equal(selected.key, 'baozi');
  assert.equal(selected.manual, true);
  assert.throws(() => selectSource({ state: { sources: {} }, probes, inputKey: 'missing' }), /未知源/);
});

test('agent loop executes tool calls, records token usage, and stops on accepted finish', async () => {
  const responses = [
    {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"baozi.js"}' },
        }],
      },
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
    {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_2',
          type: 'function',
          function: { name: 'finish', arguments: '{"success":false,"summary":"站点临时故障"}' },
        }],
      },
      usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 },
    },
  ];
  const calls = [];
  const messages = [];
  const result = await runAgentLoop({
    messages,
    callModel: async () => responses.shift(),
    executeTool: async (name, args) => {
      calls.push([name, args]);
      if (name === 'read_file') return { content: 'ok' };
      return { accepted: true, success: false, summary: args.summary };
    },
    maxRounds: 5,
  });
  assert.equal(result.finished, true);
  assert.equal(result.success, false);
  assert.equal(result.summary, '站点临时故障');
  assert.equal(result.usage.api_calls, 2);
  assert.equal(result.usage.total_tokens, 41);
  assert.deepEqual(calls.map(([name]) => name), ['read_file', 'finish']);
  assert.equal(messages.filter((m) => m.role === 'tool').length, 2);
});

test('agent loop nudges a text-only model and eventually stops', async () => {
  let calls = 0;
  const result = await runAgentLoop({
    messages: [],
    callModel: async () => {
      calls++;
      return { message: { role: 'assistant', content: '完成。' }, usage: {} };
    },
    executeTool: async () => ({ error: 'should not run' }),
    maxRounds: 10,
  });
  assert.equal(result.finished, false);
  assert.equal(result.success, false);
  assert.equal(calls, 3);
});
