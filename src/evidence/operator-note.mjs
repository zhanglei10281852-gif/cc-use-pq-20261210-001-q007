import { review } from './review.mjs';

const dispositionLabels = Object.freeze({
  approved: '可放行',
  blocked: '阻止放行',
  inconclusive: '证据不足',
});
const stageLabels = Object.freeze({
  valid: '读数有效',
  uncertain: '读数待核查',
});
const routes = Object.freeze({
  battery: '动力电池',
  optical: '光伏材料',
  mixed: '混合料',
  review: '人工复核',
});
const eventLabels = Object.freeze({
  ...stageLabels,
  ...routes,
  begin: '开始扫描',
  commit: '确认工位',
  end: '扫描完成',
});
const findingLabels = Object.freeze({
  unchanged: '行为与名称均一致',
  'name-only-change': '仅名称变化（物理工位与扫描阶段一致）',
  'real-diversion': '真实偏移（物理工位或扫描阶段偏离工况要求）',
  insufficient: '资料不足（无法判定）',
  'evidence-conflict': '证据冲突（输出与实际命中工位互不相容）',
});
const terminationLabels = Object.freeze({
  complete: '已结束',
  'guest-error': '控制器异常退出',
  deadline: '达到时限',
  'trace-limit': '达到取证容量上限',
  'stdout-limit': '达到输出容量上限',
  cancelled: '已取消',
  signal: '进程中止',
});

function showLabel(labels, value) {
  return Object.hasOwn(labels, value) ? labels[value] : '未知';
}

function localizedPath(value) {
  return value.length === 0 ? '无可归属路径' : value.map((event) => showLabel(eventLabels, event)).join(' → ');
}

function describeSide(name, side, vocab) {
  const { analysis, capture } = side;
  const route = analysis.route === null ? '未证实' : showLabel(routes, analysis.route);
  const phase = analysis.phase === null ? '未证实' : showLabel(stageLabels, analysis.phase);
  const outputLabel = analysis.outputLabel === null ? '无有效输出标签' : analysis.outputLabel;
  return [
    '- ' + name + ' · 词表 `' + vocab.id + '` · ' + showLabel(terminationLabels, capture.termination) +
      ' · ' + phase + ' · 工位 ' + route,
    '- 观察路径（标准口径） · ' + localizedPath(analysis.path),
    '- 实际探针名称（固件原始名称按顺序保留） · ' +
      (analysis.cueSymbols.length === 0 ? '无' : analysis.cueSymbols.join(' → ')),
    '- 标准输出原文 `' + capture.stdout.replace(/\n$/, '') + '` · 按词表归属输出标签 `' + outputLabel +
      '` · 扫描区间指令记录 ' + analysis.cycleInstructionCount + ' 条 · 原始日志 ' +
      capture.traceBytes + ' 字节',
  ];
}

function explain(reason) {
  const sideName = reason.side === 'reference' ? '参考固件' :
    reason.side === 'candidate' ? '待验固件' : '两版对比';
  if (reason.code === 'path-changed') {
    return '- 两版业务路径存在差异：参考 ' + reason.expected.join(' → ') +
      '，待验 ' + reason.observed.join(' → ') + '。';
  }
  if (reason.code === 'phase') {
    return '- ' + sideName + '的扫描状态为' + showLabel(stageLabels, reason.observed) +
      '，工况要求' + showLabel(stageLabels, reason.expected) + '。';
  }
  if (reason.code === 'route') {
    return '- ' + sideName + '进入' + showLabel(routes, reason.observed) +
      '，工况要求进入' + showLabel(routes, reason.expected) + '。';
  }
  if (reason.code === 'evidence-conflict') {
    return '- ' + sideName + '存在证据冲突：指令轨迹归属工位为' + showLabel(routes, reason.expected) +
      '，但标准输出标签 `' + reason.observed + '` 按词表归属另一工位，两条互不相容。';
  }
  if (reason.code === 'unverified-observation') {
    const counts = Object.entries(reason.observed).map(([name, count]) => name + ' × ' + count);
    return '- ' + sideName + '的证据缺口 · ' + counts.join('、') + '。';
  }
  return '- ' + sideName + '有待核实的运行记录。';
}

function renameLines(item) {
  const lines = [];
  for (const rename of item.symbolRenames ?? []) {
    lines.push('- 探针更名（' + showLabel(eventLabels, rename.event) + '）：`' +
      rename.reference + '` → `' + rename.candidate + '`，归属同一标准事件。');
  }
  for (const rename of item.labelRenames ?? []) {
    lines.push('- 输出标签更名（' + showLabel(routes, rename.station) + '）：`' +
      rename.reference + '` → `' + rename.candidate + '`，归属同一物理工位。');
  }
  return lines;
}

export async function operatorNote(archive, id) {
  const report = await archive.read(id);
  await review(archive, id);
  const output = [
    '# 固件放行记录',
    '',
    '工况组 ' + report.suite.id + ' · ' + showLabel(dispositionLabels, report.summary.decision),
    '',
    '证据编号 `' + report.id + '`',
    '',
    '参考词表 `' + report.vocabs.reference.id + '`（摘要 `' + report.vocabs.reference.digest + '`）',
    '',
    '待验词表 `' + report.vocabs.candidate.id + '`（摘要 `' + report.vocabs.candidate.digest + '`）',
    '',
    '参考构件 `' + report.controllers.reference.buildId + '`',
    '',
    '待验构件 `' + report.controllers.candidate.buildId + '`',
    '',
    '可放行 ' + report.summary.counts.approved + ' 个，阻止放行 ' + report.summary.counts.blocked +
      ' 个，证据不足 ' + report.summary.counts.inconclusive + ' 个。',
    '',
    '判定分类：仅名称变化 ' + report.summary.findings['name-only-change'] +
      ' 个，真实偏移 ' + report.summary.findings['real-diversion'] +
      ' 个，资料不足 ' + report.summary.findings.insufficient +
      ' 个，证据冲突 ' + report.summary.findings['evidence-conflict'] +
      ' 个，完全一致 ' + report.summary.findings.unchanged + ' 个。',
  ];
  for (const item of report.cases) {
    output.push(
      '',
      '## ' + item.id + ' · ' + showLabel(dispositionLabels, item.decision) +
        ' · ' + showLabel(findingLabels, item.finding),
      '',
      ...describeSide('参考固件', item.reference, report.vocabs.reference),
      ...describeSide('待验固件', item.candidate, report.vocabs.candidate),
      ...renameLines(item),
      ...item.reasons.map(explain),
    );
  }
  return output.join('\n') + '\n';
}
