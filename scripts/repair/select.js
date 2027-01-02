'use strict';

const fs = require('node:fs');

function readJsonFile(file, fallback) {
  if (!file || !fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function selectSource({ state, probes, openPrs = [], inputKey = '' }) {
  const probeList = Array.isArray(probes?.sources) ? probes.sources : [];
  const probeMap = new Map(probeList.map((probe) => [probe.key, probe]));
  const openHeads = (Array.isArray(openPrs) ? openPrs : [])
    .map((item) => (typeof item === 'string' ? item : item?.headRefName))
    .filter(Boolean);
  const hasOpenPr = (key) => openHeads.some((head) => head.startsWith(`auto-repair/${key}-`));

  const manualKey = String(inputKey ?? '').trim();
  if (manualKey) {
    const probe = probeMap.get(manualKey);
    if (!probe) throw new Error(`未知源 key: ${manualKey}`);
    if (hasOpenPr(manualKey)) {
      return { key: '', name: '', manual: true, reason: '该源已有打开的自动修复 PR' };
    }
    return {
      key: manualKey,
      name: probe.name ?? manualKey,
      manual: true,
      reason: '手动选择',
    };
  }

  const broken = Object.entries(state?.sources ?? {})
    .filter(([key, entry]) => entry?.status === 'broken' && probeMap.has(key))
    .sort(([, a], [, b]) => String(a.firstFailureAt ?? '').localeCompare(String(b.firstFailureAt ?? '')));

  for (const [key] of broken) {
    if (hasOpenPr(key)) continue;
    const probe = probeMap.get(key);
    return {
      key,
      name: probe.name ?? key,
      manual: false,
      reason: '健康检查连续失败',
    };
  }
  return { key: '', name: '', manual: false, reason: broken.length ? '所有失败源已有打开的修复 PR' : '没有连续失败的源' };
}

function appendOutput(values) {
  const lines = Object.entries(values).map(
    ([key, value]) => `${key}=${String(value ?? '').replace(/\r?\n/g, ' ')}`,
  );
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  }
  for (const line of lines) console.log(line);
}

function main() {
  const state = readJsonFile(process.env.HEALTH_STATE_FILE, { sources: {} });
  const probes = readJsonFile(
    process.env.HEALTH_PROBES_FILE ?? 'scripts/healthcheck/probes.json',
    { sources: [] },
  );
  const openPrs = readJsonFile(process.env.OPEN_PRS_FILE, []);
  const selected = selectSource({
    state,
    probes,
    openPrs,
    inputKey: process.env.INPUT_SOURCE_KEY ?? '',
  });
  console.log(`[repair-select] ${selected.reason}${selected.key ? `: ${selected.key}` : ''}`);
  appendOutput({
    source_key: selected.key,
    source_name: selected.name,
  });
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[repair-select] ${error.message ?? error}`);
    process.exitCode = 1;
  }
}

module.exports = { selectSource };
