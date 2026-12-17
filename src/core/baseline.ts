import fs from 'fs';
import path from 'path';
import { BASELINE_METRICS } from './types.js';
import type {
  BaselineCaseChange, BaselineCellChange, BaselineComparison, BaselineMetric, CellSummary, MetricChange,
  RunManifest, RunSummary,
} from './types.js';

/** Which way is "better" for each compared metric (matches the skills-delta colouring: fewer turns/tokens/time, higher pass rate). */
export const HIGHER_IS_BETTER: Record<BaselineMetric, boolean> = {
  avgTurns: false, avgToolCalls: false, p50DurationMs: false, avgTotalTokens: false, passRate: true, meanScore: true,
};

const change = (before: number | null | undefined, after: number | null | undefined): MetricChange => {
  const b = before ?? null;
  const a = after ?? null;
  return { before: b, after: a, delta: b === null || a === null ? null : a - b };
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const missing = (v: unknown) => v === undefined || v === null || v === '';
const finishedCount = (c: CellSummary) => c.completed + c.judgeErrors;

/**
 * Manifest differences that make a before/after comparison suspect. Only fields recorded on both sides are compared;
 * a field missing from one manifest is reported as "cannot compare", never guessed.
 */
export function compareManifests(baseline: RunManifest, current: RunManifest): string[] {
  const out: string[] = [];
  const check = (label: string, b: unknown, a: unknown) => {
    if (missing(b) && missing(a)) return;
    if (missing(b) || missing(a)) {
      out.push(`Cannot compare ${label}: not recorded in the ${missing(b) ? 'baseline' : 'this-run'} manifest.`);
    } else if (!same(b, a)) {
      out.push(`${label} differs: baseline ${String(b)}, this run ${String(a)}.`);
    }
  };
  check('Target repo', baseline.config?.target?.repo ?? baseline.workspace?.repo, current.config?.target?.repo ?? current.workspace?.repo);
  check('Target project', baseline.config?.target?.projectSlug, current.config?.target?.projectSlug);
  check('Target ref', baseline.config?.target?.ref ?? baseline.workspace?.ref, current.config?.target?.ref ?? current.workspace?.ref);
  check('Target commit', baseline.workspace?.sha?.slice(0, 10), current.workspace?.sha?.slice(0, 10));
  check('Skills repo', baseline.skills?.repo, current.skills?.repo);
  check('Skills ref', baseline.skills?.ref, current.skills?.ref);
  check('Skills resolved SHA', baseline.skills?.resolvedSha?.slice(0, 10), current.skills?.resolvedSha?.slice(0, 10));
  check('Repetitions per session', baseline.repetitions, current.repetitions);

  const bCases = baseline.suite?.caseIds;
  const aCases = current.suite?.caseIds;
  if (missing(bCases) || missing(aCases)) {
    if (!(missing(bCases) && missing(aCases))) out.push(`Cannot compare cases: not recorded in the ${missing(bCases) ? 'baseline' : 'this-run'} manifest.`);
  } else if (!same([...bCases].sort(), [...aCases].sort())) {
    const notInThis = bCases.filter((id) => !aCases.includes(id));
    const notInBaseline = aCases.filter((id) => !bCases.includes(id));
    out.push(`Cases differ (baseline ${bCases.length}, this run ${aCases.length})${notInThis.length ? `; only in baseline: ${notInThis.join(', ')}` : ''}${notInBaseline.length ? `; only in this run: ${notInBaseline.join(', ')}` : ''}.`);
  }
  return out;
}

export interface BaselineSide { manifest: RunManifest; summary: RunSummary }

/** Joins two runs' summaries on model × condition (and case) into before → after changes. */
export function buildBaselineComparison(
  runDirRef: string,
  baseline: BaselineSide,
  current: BaselineSide,
): BaselineComparison {
  const key = (x: { model: string; condition: string }) => `${x.model}\u0000${x.condition}`;
  const bCells = new Map(baseline.summary.cells.map((c) => [key(c), c]));
  const aCells = new Map(current.summary.cells.map((c) => [key(c), c]));

  const cells: BaselineCellChange[] = [];
  const onlyInThisRun: BaselineComparison['onlyInThisRun'] = [];
  for (const a of current.summary.cells) {
    const b = bCells.get(key(a));
    if (!b) { onlyInThisRun.push({ model: a.model, condition: a.condition }); continue; }
    cells.push({
      model: a.model,
      condition: a.condition,
      sessions: { before: b.sessions, after: a.sessions },
      finished: { before: finishedCount(b), after: finishedCount(a) },
      metrics: Object.fromEntries(BASELINE_METRICS.map((m) => [m, change(b[m], a[m])])) as Record<BaselineMetric, MetricChange>,
    });
  }
  const onlyInBaseline = baseline.summary.cells.filter((b) => !aCells.has(key(b))).map((b) => ({ model: b.model, condition: b.condition }));

  const shared = new Set(cells.map(key));
  const caseKey = (x: { caseId: string; model: string; condition: string }) => `${x.caseId}\u0000${key(x)}`;
  const bCases = new Map(baseline.summary.byCase.filter((c) => shared.has(key(c))).map((c) => [caseKey(c), c]));
  const aCasesIn = current.summary.byCase.filter((c) => shared.has(key(c)));
  const byCase: BaselineCaseChange[] = aCasesIn.map((a) => {
    const b = bCases.get(caseKey(a));
    return {
      caseId: a.caseId, model: a.model, condition: a.condition, presence: b ? 'both' : 'this-run-only',
      passRate: change(b?.passRate, a.passRate), meanScore: change(b?.meanScore, a.meanScore), avgTurns: change(b?.avgTurns, a.avgTurns),
    };
  });
  const aCaseKeys = new Set(aCasesIn.map(caseKey));
  for (const [k, b] of bCases) {
    if (aCaseKeys.has(k)) continue;
    byCase.push({
      caseId: b.caseId, model: b.model, condition: b.condition, presence: 'baseline-only',
      passRate: change(b.passRate, null), meanScore: change(b.meanScore, null), avgTurns: change(b.avgTurns, null),
    });
  }

  return {
    runId: baseline.manifest.runId,
    runDir: runDirRef,
    startedAt: baseline.manifest.startedAt ?? null,
    generatedAt: new Date().toISOString(),
    warnings: compareManifests(baseline.manifest, current.manifest),
    cells, onlyInBaseline, onlyInThisRun, byCase,
  };
}

/** Reads a run dir's manifest + summary; throws a message naming what is missing. */
export function loadBaselineSide(runDir: string): BaselineSide {
  const read = <T>(file: string): T => {
    const p = path.join(runDir, file);
    if (!fs.existsSync(p)) throw new Error(`Baseline run dir ${runDir} has no ${file}${file === 'summary.json' ? ' (run finalize on it first)' : ''}`);
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as T;
  };
  return { manifest: read<RunManifest>('manifest.json'), summary: read<RunSummary>('summary.json') };
}

/** The `baseline` field persisted in this run's existing summary.json, if any (survives a plain finalize). */
export function readPersistedBaseline(runDir: string): BaselineComparison | undefined {
  const p = path.join(runDir, 'summary.json');
  if (!fs.existsSync(p)) return undefined;
  try { return (JSON.parse(fs.readFileSync(p, 'utf-8')) as RunSummary).baseline; } catch { return undefined; }
}

/**
 * Decides the baseline for a finalize: an explicit `baselineDir` wins; otherwise the one persisted in the existing
 * summary.json is recomputed from its (re-resolved) run dir. If that dir is gone, the persisted comparison is carried
 * over unchanged, with a warning, rather than silently dropped. `baselineDir === false` clears it.
 */
export function resolveBaseline(
  runDir: string,
  current: BaselineSide,
  baselineDir: string | false | undefined,
  log: (msg: string) => void = console.warn,
): BaselineComparison | undefined {
  if (baselineDir === false) return undefined;
  const persisted = baselineDir === undefined ? readPersistedBaseline(runDir) : undefined;
  if (baselineDir === undefined && !persisted) return undefined;

  const abs = baselineDir !== undefined ? path.resolve(baselineDir) : path.resolve(runDir, persisted!.runDir);
  if (baselineDir === undefined && !fs.existsSync(path.join(abs, 'summary.json'))) {
    const msg = `Baseline run dir ${abs} (from the persisted comparison) is missing; keeping the comparison persisted ${persisted!.generatedAt}.`;
    log(`warning: ${msg}`);
    return { ...persisted!, warnings: [...persisted!.warnings.filter((w) => !w.startsWith('Baseline run dir ')), msg] };
  }
  if (abs === path.resolve(runDir)) throw new Error('--baseline must be a different run dir than the one being finalized');
  const baseline = loadBaselineSide(abs);
  if (baseline.manifest.runId === current.manifest.runId) throw new Error('--baseline has the same runId as the run being finalized');
  return buildBaselineComparison(path.relative(path.resolve(runDir), abs) || '.', baseline, current);
}

const fmtNum = (n: number | null, d = 1) => (n === null ? '–' : Number.isInteger(n) ? String(n) : n.toFixed(d));
const fmtMs = (n: number | null) => (n === null ? '–' : `${(n / 1000).toFixed(1)}s`);
const fmtPct = (n: number | null) => (n === null ? '–' : `${(n * 100).toFixed(0)}%`);
const sign = (d: number | null, f: (x: number) => string) => (d === null ? '' : ` (${d > 0 ? '+' : d < 0 ? '−' : '±'}${f(Math.abs(d))})`);

/** Plain-text summary for the CLI: warnings, then one line per shared cell. */
export function formatBaselineComparison(cmp: BaselineComparison): string {
  const lines = [`Compared to baseline ${cmp.runId.slice(0, 8)} (${cmp.runDir})`];
  for (const w of cmp.warnings) lines.push(`  ! ${w}`);
  const fmt: Record<BaselineMetric, [string, (n: number | null) => string, (n: number) => string]> = {
    avgTurns: ['turns', (n) => fmtNum(n), (n) => n.toFixed(1)],
    avgToolCalls: ['tools', (n) => fmtNum(n), (n) => n.toFixed(1)],
    p50DurationMs: ['p50', fmtMs, (n) => `${(n / 1000).toFixed(1)}s`],
    avgTotalTokens: ['tokens', (n) => (n === null ? '–' : Math.round(n).toLocaleString('en-US')), (n) => Math.round(n).toLocaleString('en-US')],
    passRate: ['pass', fmtPct, (n) => `${(n * 100).toFixed(0)}pp`],
    meanScore: ['score', (n) => fmtNum(n, 2), (n) => n.toFixed(2)],
  };
  for (const c of cmp.cells) {
    const parts = BASELINE_METRICS.map((m) => {
      const [label, f, fd] = fmt[m];
      const x = c.metrics[m];
      return `${label} ${f(x.before)}→${f(x.after)}${sign(x.delta, fd)}`;
    });
    lines.push(`  ${`${c.model} · ${c.condition}`.padEnd(22)} n ${c.sessions.before}→${c.sessions.after}  ${parts.join('  ')}`);
  }
  for (const c of cmp.onlyInThisRun) lines.push(`  ${`${c.model} · ${c.condition}`.padEnd(22)} not in baseline`);
  for (const c of cmp.onlyInBaseline) lines.push(`  ${`${c.model} · ${c.condition}`.padEnd(22)} not in this run`);
  return lines.join('\n');
}
