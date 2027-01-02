#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_CLI_TIMEOUT_MS = 90_000;
const DEFAULT_IMAGE_TIMEOUT_MS = 30_000;
const FAILURE_THRESHOLD = 2;
const MAX_HISTORY = 30;
const MAX_ERROR_LENGTH = 500;
const MAX_CHAPTER_CANDIDATES = 3;
const MAX_IMAGE_CANDIDATES = 2;
const IMAGE_USER_AGENT = 'venera/v2.0.0';

class ProbeFailure extends Error {
  constructor(stage, message) {
    super(message);
    this.name = 'ProbeFailure';
    this.stage = stage;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    args[key] = value;
    i++;
  }
  return args;
}

function sanitizeError(value) {
  let text = String(value ?? '');
  text = text
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > MAX_ERROR_LENGTH) {
    text = text.slice(0, MAX_ERROR_LENGTH - 3) + '...';
  }
  return text;
}

function cliFailureText(result) {
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') return 'CLI 命令超时';
    return sanitizeError(result.error.message);
  }
  const stderrLines = String(result.stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^#\d+\s/.test(line))
    .filter((line) => !/^Unhandled exception:/i.test(line));
  if (stderrLines.length > 0) {
    return sanitizeError(stderrLines.join(' '));
  }
  return `CLI 退出码 ${result.code ?? 'unknown'}`;
}

function parseCliJson(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) {
    throw new ProbeFailure('parse', 'CLI 没有返回 JSON');
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    // Some sources print diagnostics before the JSON result.
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch (_) {
        // fall through to the error below
      }
    }
  }
  throw new ProbeFailure('parse', 'CLI 返回内容不是有效 JSON');
}

function extractChapterCandidates(chapters, limit = MAX_CHAPTER_CANDIDATES) {
  const result = [];
  const seen = new Set();

  function visit(value) {
    if (!value || result.length >= limit) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
        if (result.length >= limit) return;
      }
      return;
    }
    if (typeof value === 'object') {
      for (const [id, title] of Object.entries(value)) {
        if (result.length >= limit) return;
        if (typeof title === 'string') {
          if (!seen.has(id)) {
            seen.add(id);
            result.push({ id, title });
          }
        } else {
          visit(title);
        }
      }
    }
  }

  visit(chapters);
  return result;
}

function normalizePages(data) {
  let list = data;
  if (data && !Array.isArray(data) && typeof data === 'object') {
    list = data.images ?? data.pages ?? data.data;
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((url) => typeof url === 'string' && url.trim())
    .map((url) => (url.startsWith('//') ? `https:${url}` : url.trim()))
    .filter((url) => /^https?:\/\//i.test(url));
}

function parseLoadedVersion(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  const match = last.match(/\s(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\s*$/);
  return match ? match[1] : null;
}

function createCliRunner(cliPath) {
  return async (args) => {
    const result = spawnSync(cliPath, args, {
      encoding: 'utf8',
      timeout: DEFAULT_CLI_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return {
      code: result.status,
      signal: result.signal,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      error: result.error ?? null,
    };
  };
}

async function invokeCli(runCli, args, stage, attempts = 2) {
  let lastError = 'CLI 调用失败';
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await runCli(args);
    if (result.code === 0) return result;
    lastError = cliFailureText(result);
    if (attempt + 1 < attempts) await sleep(2000);
  }
  throw new ProbeFailure(stage, lastError);
}

async function checkImage(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const headers = {
    'User-Agent': IMAGE_USER_AGENT,
    Range: 'bytes=0-1023',
    ...(options.headers ?? {}),
  };
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const contentType = String(response.headers.get('content-type') ?? '').toLowerCase();
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`图片返回 HTTP ${response.status}`);
      }
      if (!contentType.startsWith('image/')) {
        throw new Error(`图片 Content-Type 异常: ${contentType || '空'}`);
      }
      try {
        await response.body?.cancel();
      } catch (_) {
        // The body may already be closed; headers are enough for this check.
      }
      return { status: response.status, contentType };
    } catch (error) {
      lastError = error;
      if (attempt === 0) await sleep(1500);
    }
  }
  throw lastError ?? new Error('图片不可访问');
}

async function checkSource(probe, options) {
  const runCli = options.runCli;
  const rootDir = options.rootDir ?? process.cwd();
  const imageCheck = options.checkImage ?? checkImage;
  const sourcePath = path.resolve(rootDir, probe.file);
  const key = probe.key;
  const name = probe.name ?? key;
  let version = null;

  try {
    if (!key || !probe.file) {
      throw new ProbeFailure('config', '探测配置缺少 key 或 file');
    }
    if (!fs.existsSync(sourcePath)) {
      throw new ProbeFailure('validate', `源文件不存在: ${probe.file}`);
    }

    await invokeCli(runCli, ['source', 'validate', probe.file], 'validate', 1);
    const loaded = await invokeCli(runCli, ['source', 'load', '-f', probe.file], 'load');
    version = parseLoadedVersion(loaded.stdout);

    if (probe.depth === 'load') {
      return { ok: true, stage: null, error: null, version, key, name };
    }
    if (!probe.search || typeof probe.search !== 'string') {
      throw new ProbeFailure('config', '探测配置缺少 search 关键词');
    }

    const searchResult = await invokeCli(runCli, [key, 'search', probe.search], 'search');
    const searchJson = parseCliJson(searchResult.stdout);
    const comics = Array.isArray(searchJson.data) ? searchJson.data : [];
    if (comics.length === 0) {
      throw new ProbeFailure('search', '搜索结果为空');
    }
    const firstComic = comics.find((item) => item && typeof item === 'object' && item.id);
    if (!firstComic) {
      throw new ProbeFailure('search', '搜索结果缺少漫画 id');
    }
    if (probe.depth === 'search') {
      return { ok: true, stage: null, error: null, version, key, name };
    }

    const comicId = probe.comicId || firstComic.id;
    const infoResult = await invokeCli(runCli, [key, 'info', String(comicId)], 'info');
    const infoJson = parseCliJson(infoResult.stdout);
    const details = infoJson.data;
    if (!details || typeof details !== 'object') {
      throw new ProbeFailure('info', '详情没有返回漫画信息');
    }

    let chapters = [];
    if (probe.chapterId !== undefined && probe.chapterId !== null) {
      chapters = [{ id: String(probe.chapterId), title: '指定章节' }];
    } else {
      chapters = extractChapterCandidates(details.chapters);
    }
    if (chapters.length === 0) {
      throw new ProbeFailure('info', '详情没有返回章节');
    }
    if (probe.depth === 'info') {
      return { ok: true, stage: null, error: null, version, key, name };
    }

    let lastFailure = null;
    for (const chapter of chapters.slice(0, MAX_CHAPTER_CANDIDATES)) {
      try {
        const pagesResult = await invokeCli(
          runCli,
          [key, 'pages', '--ep', chapter.id, String(comicId)],
          'pages',
        );
        const pagesJson = parseCliJson(pagesResult.stdout);
        const images = normalizePages(pagesJson.data);
        if (images.length === 0) {
          throw new ProbeFailure('pages', `章节 ${chapter.id} 没有返回图片`);
        }
        let imageFailure = null;
        for (const imageUrl of images.slice(0, MAX_IMAGE_CANDIDATES)) {
          try {
            await imageCheck(imageUrl, { headers: probe.imageHeaders });
            return { ok: true, stage: null, error: null, version, key, name };
          } catch (error) {
            imageFailure = error;
          }
        }
        throw new ProbeFailure(
          'image',
          imageFailure ? sanitizeError(imageFailure.message ?? imageFailure) : '图片不可访问',
        );
      } catch (error) {
        lastFailure = error instanceof ProbeFailure
          ? error
          : new ProbeFailure('pages', sanitizeError(error.message ?? error));
      }
    }
    throw lastFailure ?? new ProbeFailure('pages', '没有可用章节');
  } catch (error) {
    const failure = error instanceof ProbeFailure
      ? error
      : new ProbeFailure('unknown', sanitizeError(error.stack ?? error.message ?? error));
    return {
      ok: false,
      stage: failure.stage,
      error: sanitizeError(failure.message),
      version,
      key,
      name,
    };
  }
}

function updateSourceState(previous, result, checkedAt, threshold = FAILURE_THRESHOLD) {
  const prev = previous && typeof previous === 'object' ? previous : {};
  const history = Array.isArray(prev.history) ? [...prev.history] : [];
  const entry = {
    at: checkedAt,
    ok: result.ok,
    stage: result.ok ? null : result.stage,
    error: result.ok ? null : result.error,
  };
  history.push(entry);
  while (history.length > MAX_HISTORY) history.shift();

  if (result.ok) {
    return {
      name: result.name ?? prev.name ?? result.key,
      status: 'ok',
      consecutiveFailures: 0,
      version: result.version ?? prev.version ?? null,
      stage: null,
      error: null,
      lastCheckedAt: checkedAt,
      lastSuccessAt: checkedAt,
      lastFailureAt: prev.lastFailureAt ?? null,
      firstFailureAt: null,
      history,
    };
  }

  const consecutiveFailures = (Number(prev.consecutiveFailures) || 0) + 1;
  return {
    name: result.name ?? prev.name ?? result.key,
    status: consecutiveFailures >= threshold ? 'broken' : 'suspected',
    consecutiveFailures,
    version: result.version ?? prev.version ?? null,
    stage: result.stage,
    error: result.error,
    lastCheckedAt: checkedAt,
    lastSuccessAt: prev.lastSuccessAt ?? null,
    lastFailureAt: checkedAt,
    firstFailureAt: prev.firstFailureAt ?? checkedAt,
    history,
  };
}

function buildIssueSignature(results) {
  const broken = results
    .filter((item) => item.status === 'broken')
    .map((item) => ({
      key: item.key,
      stage: item.stage,
      error: item.error,
    }))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));
  return crypto.createHash('sha256').update(JSON.stringify(broken)).digest('hex');
}

function escapeMarkdown(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function statusLabel(status) {
  if (status === 'ok') return '✅ 正常';
  if (status === 'suspected') return '⚠️ 疑似';
  if (status === 'broken') return '❌ 连续失败';
  return `⏭️ ${status}`;
}

function renderReport(results, checkedAt, options = {}) {
  const workflowUrl = options.workflowUrl ?? '';
  const rows = results.map((item) => {
    const source = `${escapeMarkdown(item.name)} (\`${escapeMarkdown(item.key)}\`)`;
    return `| ${statusLabel(item.status)} | ${source} | ${escapeMarkdown(item.version ?? '-')} | ${item.consecutiveFailures} | ${escapeMarkdown(item.stage ?? '-')} | ${escapeMarkdown(item.error ?? '-')} |`;
  });
  const counts = results.reduce(
    (acc, item) => {
      acc[item.status] = (acc[item.status] ?? 0) + 1;
      return acc;
    },
    {},
  );
  const lines = [
    '# 漫画源自动体检',
    '',
    `检查时间：${checkedAt}`,
    '',
    `受检源：${results.length} 个 · 正常：${counts.ok ?? 0} · 疑似：${counts.suspected ?? 0} · 连续失败：${counts.broken ?? 0}`,
    '',
    `判定规则：单个源连续失败 ${FAILURE_THRESHOLD} 次才会确认异常并创建/更新 Issue；单次失败只标记为“疑似”。`,
    '',
    '| 状态 | 源 | 版本 | 连续失败 | 失败阶段 | 错误摘要 |',
    '|---|---|---|---:|---|---|',
    ...rows,
    '',
    '本报告由 GitHub Actions 自动生成，只做匿名公共检查，不包含账号、Cookie 或 Token。',
  ];
  if (workflowUrl) {
    lines.push('', `[查看工作流运行记录](${workflowUrl})`);
  }
  return lines.join('\n') + '\n';
}

function renderIssueBody(results, checkedAt, options = {}) {
  const broken = results.filter((item) => item.status === 'broken');
  const signature = options.signature ?? buildIssueSignature(results);
  const workflowUrl = options.workflowUrl ?? '';
  const lines = [
    `<!-- health-signature: ${signature} -->`,
    '## 自动体检发现连续失败的漫画源',
    '',
    `以下源至少连续失败 ${FAILURE_THRESHOLD} 次，需要检查站点、接口或源脚本：`,
    '',
    '| 源 | 失败阶段 | 首次发现（UTC） | 错误摘要 |',
    '|---|---|---|---|',
    ...broken.map((item) => {
      const source = `${escapeMarkdown(item.name)} (\`${escapeMarkdown(item.key)}\`)`;
      return `| ${source} | ${escapeMarkdown(item.stage ?? '-')} | ${escapeMarkdown(item.firstFailureAt ?? '-')} | ${escapeMarkdown(item.error ?? '-')} |`;
    }),
    '',
    `检查时间：${checkedAt}`,
    '',
    '这是由 GitHub Actions 自动维护的告警。检查只做匿名公共访问，没有使用账号或登录凭据。',
    '如果确认是站点临时故障，可以等待下一次运行；连续检查通过后 Issue 会自动关闭。',
  ];
  if (workflowUrl) {
    lines.push('', `[查看工作流记录](${workflowUrl})`);
  }
  return lines.join('\n') + '\n';
}

function readJsonFile(file, fallback) {
  if (!file || !fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadProbes(file) {
  const config = readJsonFile(file, null);
  if (!config || !Array.isArray(config.sources) || config.sources.length === 0) {
    throw new Error('探测配置无效: 需要非空的 sources 数组');
  }
  const seen = new Set();
  for (const probe of config.sources) {
    if (!probe.key || !probe.file) {
      throw new Error('探测配置无效: 每个源都需要 key 和 file');
    }
    if (seen.has(probe.key)) {
      throw new Error(`探测配置重复的 key: ${probe.key}`);
    }
    seen.add(probe.key);
    if (!['load', 'search', 'info', 'pages'].includes(probe.depth ?? 'search')) {
      throw new Error(`探测配置 depth 无效: ${probe.key}`);
    }
  }
  return config;
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.cli) throw new Error('Missing --cli <path>');
  const probesFile = args.probes ?? 'scripts/healthcheck/probes.json';
  const outDir = args['out-dir'] ?? 'health-output';
  const stateFile = args.state ?? path.join(outDir, 'state.json');
  const now = args.now ? new Date(args.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error('Invalid --now value');
  const checkedAt = now.toISOString();
  const config = loadProbes(probesFile);
  const previousState = readJsonFile(stateFile, { schemaVersion: 1, sources: {} });
  const previousSources = previousState && typeof previousState.sources === 'object'
    ? previousState.sources
    : {};
  const runCli = createCliRunner(args.cli);
  const results = [];
  const nextSources = {};
  const workflowUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : '';

  fs.mkdirSync(outDir, { recursive: true });
  for (const probe of config.sources) {
    const result = await checkSource(probe, {
      runCli,
      rootDir: process.cwd(),
    });
    const state = updateSourceState(previousSources[probe.key], result, checkedAt);
    nextSources[probe.key] = state;
    results.push({ ...state, key: probe.key, name: probe.name ?? state.name ?? probe.key });
    console.log(
      `[health] ${probe.key}: ${state.status}${state.error ? ` (${state.stage}: ${state.error})` : ''}`,
    );
  }

  const state = {
    schemaVersion: 1,
    updatedAt: checkedAt,
    sources: nextSources,
  };
  const issueSignature = buildIssueSignature(results);
  const issueNeeded = results.some((item) => item.status === 'broken');
  const report = {
    generatedAt: checkedAt,
    failureThreshold: FAILURE_THRESHOLD,
    summary: {
      total: results.length,
      ok: results.filter((item) => item.status === 'ok').length,
      suspected: results.filter((item) => item.status === 'suspected').length,
      broken: results.filter((item) => item.status === 'broken').length,
    },
    sources: results,
    issueNeeded,
    issueSignature,
  };
  const reportMarkdown = renderReport(results, checkedAt, { workflowUrl });
  const issueBody = renderIssueBody(results, checkedAt, { signature: issueSignature, workflowUrl });

  fs.writeFileSync(path.join(outDir, 'state.json'), JSON.stringify(state, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'report.md'), reportMarkdown);
  fs.writeFileSync(path.join(outDir, 'issue-body.md'), issueBody);
  fs.writeFileSync(path.join(outDir, 'issue-signature.txt'), issueSignature + '\n');

  console.log(
    `[health] done: total=${results.length} ok=${report.summary.ok} suspected=${report.summary.suspected} broken=${report.summary.broken} issueNeeded=${issueNeeded}`,
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack ?? error.message ?? error);
    process.exitCode = 1;
  });
}

module.exports = {
  checkSource,
  updateSourceState,
  extractChapterCandidates,
  normalizePages,
  buildIssueSignature,
  renderReport,
  renderIssueBody,
  loadProbes,
};
