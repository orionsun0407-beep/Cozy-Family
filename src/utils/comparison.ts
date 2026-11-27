import type {
  AlignmentResult,
  CandidateAlignment,
  ComparisonMetadata,
  ComparisonResult,
  DetectionResult,
  FastaRecord,
  OrfCandidate,
  TemplateType,
} from '../types';
import { smithWaterman } from './alignment.ts';
import { sanitizeSequence } from './fasta.ts';
import { detectSequenceType } from './sequence.ts';
import { getOrfCandidates } from './translation.ts';
import { extractMutations, formatMutationSummary } from './mutations.ts';

function emptyAlignment(): AlignmentResult {
  return {
    alignedTemplate: '',
    alignedQuery: '',
    templateStart: 0,
    templateEnd: 0,
    queryStart: 0,
    queryEnd: 0,
    score: 0,
    matches: 0,
    mismatches: 0,
    gaps: 0,
    alignedResidues: 0,
    templateCoverage: 0,
    queryCoverage: 0,
  };
}

function proteinCandidate(name: string, protein: string): OrfCandidate {
  return {
    id: `${name}:protein`,
    frameLabel: 'protein',
    frameOffset: 0,
    strand: '+',
    protein,
    startAA: 1,
    endAA: protein.length,
    metStart: protein.startsWith('M'),
    sourceLength: protein.length,
  };
}

function rankAlignment(templateCandidate: OrfCandidate, queryCandidate: OrfCandidate, alignment: AlignmentResult): number {
  const coverageReward = alignment.templateCoverage * 45 + alignment.queryCoverage * 12;
  const qualityPenalty = alignment.mismatches * 1.2 + alignment.gaps * 2.8;
  const metReward = (templateCandidate.metStart ? 8 : 0) + (queryCandidate.metStart ? 12 : 0);
  const lengthBalance = Math.min(templateCandidate.protein.length, queryCandidate.protein.length) /
    Math.max(templateCandidate.protein.length, queryCandidate.protein.length, 1);

  return alignment.score + coverageReward + metReward + lengthBalance * 8 - qualityPenalty;
}

function maxPossibleRank(templateCandidate: OrfCandidate, queryCandidate: OrfCandidate): number {
  const maxAlignmentScore = Math.min(templateCandidate.protein.length, queryCandidate.protein.length) * 4;
  const maxCoverageReward = 45 + 12;
  const maxMetReward = (templateCandidate.metStart ? 8 : 0) + (queryCandidate.metStart ? 12 : 0);
  const maxLengthBalanceReward = 8;

  return maxAlignmentScore + maxCoverageReward + maxMetReward + maxLengthBalanceReward;
}

function selectBestCandidateAlignment(
  templateCandidates: OrfCandidate[],
  queryCandidates: OrfCandidate[],
): {
  best: CandidateAlignment | null;
  evaluatedPairs: number;
  skippedPairs: number;
  rejectedPairs: number;
  cachedPairs: number;
} {
  let best: CandidateAlignment | null = null;
  let evaluatedPairs = 0;
  let skippedPairs = 0;
  let rejectedPairs = 0;
  let cachedPairs = 0;
  const alignmentCache = new Map<string, AlignmentResult>();

  for (const templateCandidate of templateCandidates) {
    for (const queryCandidate of queryCandidates) {
      if (best && maxPossibleRank(templateCandidate, queryCandidate) <= best.rankScore) {
        skippedPairs += 1;
        continue;
      }

      const cacheKey = `${templateCandidate.protein}\u0000${queryCandidate.protein}`;
      let alignment = alignmentCache.get(cacheKey);
      if (alignment) {
        cachedPairs += 1;
      } else {
        alignment = smithWaterman(templateCandidate.protein, queryCandidate.protein);
        alignmentCache.set(cacheKey, alignment);
      }
      evaluatedPairs += 1;

      // BLASTX comparisons are anchored to complete translated ORFs. Even when
      // both candidates begin with Met, a local alignment can otherwise trim
      // their leading residues and start at a later high-scoring window.
      if (alignment.templateStart !== 0 || alignment.queryStart !== 0) {
        rejectedPairs += 1;
        continue;
      }

      // A Met-only or other short coincidental match cannot establish the target.
      // Coverage is measured against the fixed target, never a smaller template ORF.
      const requiredResidues = Math.min(20, templateCandidate.protein.length);
      const identity = alignment.matches / Math.max(1, alignment.alignedResidues);
      if (alignment.alignedResidues < requiredResidues || alignment.templateCoverage < 0.5 || identity < 0.5) {
        rejectedPairs += 1;
        continue;
      }
      const rankScore = rankAlignment(templateCandidate, queryCandidate, alignment);

      if (!best || rankScore > best.rankScore) {
        best = { templateCandidate, queryCandidate, alignment, rankScore };
      }
    }
  }

  return { best, evaluatedPairs, skippedPairs, rejectedPairs, cachedPairs };
}

function metadataFromAlignment(
  mode: 'BLASTP' | 'BLASTX',
  templateType: string,
  detectedTemplateType: DetectionResult,
  alignment: AlignmentResult,
  debug: string[],
  templateCandidate?: OrfCandidate,
  queryCandidate?: OrfCandidate,
): ComparisonMetadata {
  return {
    mode,
    templateType,
    detectedTemplateType: detectedTemplateType.kind,
    templateFrame: templateCandidate?.frameLabel,
    queryFrame: queryCandidate?.frameLabel,
    templateCrossesOrigin: templateCandidate?.crossesOrigin,
    queryCrossesOrigin: queryCandidate?.crossesOrigin,
    templateOrfLength: templateCandidate?.protein.length,
    queryOrfLength: queryCandidate?.protein.length,
    templateMetStart: templateCandidate?.metStart,
    queryMetStart: queryCandidate?.metStart,
    alignmentScore: alignment.score,
    templateCoverage: alignment.templateCoverage,
    queryCoverage: alignment.queryCoverage,
    matches: alignment.matches,
    mismatches: alignment.mismatches,
    gaps: alignment.gaps,
    debug,
  };
}

export function runBlastpStyleComparison(template: FastaRecord, query: FastaRecord): ComparisonResult {
  const templateProtein = sanitizeSequence(template.sequence, { trimTerminalStops: true });
  const queryProtein = sanitizeSequence(query.sequence, { trimTerminalStops: true });
  const detectedTemplateType = detectSequenceType(templateProtein);
  const alignment = smithWaterman(templateProtein, queryProtein);
  const mutations = extractMutations(alignment, templateProtein, queryProtein);

  return {
    id: `${template.name}-${query.name}-${crypto.randomUUID()}`,
    mode: 'BLASTP',
    templateName: template.name,
    queryName: query.name,
    templateProteinUsed: templateProtein,
    queryProteinUsed: queryProtein,
    alignment,
    mutations,
    mutationSummary: formatMutationSummary(query.name, mutations),
    metadata: metadataFromAlignment('BLASTP', 'Protein', detectedTemplateType, alignment, [
      `Protein local alignment: template ${templateProtein.length} aa, query ${queryProtein.length} aa.`,
    ]),
    warnings: alignment.score <= 0 ? ['未找到可靠的局部蛋白质比对窗口。'] : [],
  };
}

function makeNoCandidateResult(
  template: FastaRecord,
  query: FastaRecord,
  templateType: string,
  message: string,
  targetCandidate?: OrfCandidate,
): ComparisonResult {
  const detectedTemplateType = detectSequenceType(template.sequence);
  const alignment = emptyAlignment();
  return {
    id: `${template.name}-${query.name}-${crypto.randomUUID()}`,
    mode: 'BLASTX',
    status: 'unreliable',
    templateName: template.name,
    queryName: query.name,
    templateProteinUsed: targetCandidate?.protein ?? '',
    queryProteinUsed: '',
    alignment,
    mutations: [],
    mutationSummary: `${query.name || 'Query'}-未检出可靠的目标序列（无法判断突变）`,
    metadata: metadataFromAlignment('BLASTX', templateType, detectedTemplateType, alignment, [message], targetCandidate),
    warnings: [message],
  };
}

function templateOrfs(template: FastaRecord, templateType: Exclude<TemplateType, 'Auto'>): OrfCandidate[] {
  if (templateType === 'Protein') {
    const candidate = proteinCandidate(template.name, sanitizeSequence(template.sequence, { trimTerminalStops: true }));
    return candidate.metStart ? [candidate] : [];
  }
  return getOrfCandidates(template.sequence, template.circular).filter((candidate) => candidate.metStart);
}

function queryOrfs(query: FastaRecord): OrfCandidate[] {
  return getOrfCandidates(query.sequence, query.circular).filter((candidate) => candidate.metStart);
}

function compareWithTarget(
  template: FastaRecord,
  query: FastaRecord,
  resolvedTemplateType: Exclude<TemplateType, 'Auto'>,
  targetCandidate: OrfCandidate | undefined,
  queryCandidates: OrfCandidate[],
): ComparisonResult {
  const detectedTemplateType = detectSequenceType(template.sequence);
  const warnings: string[] = [];

  if (!targetCandidate) {
    return makeNoCandidateResult(template, query, resolvedTemplateType, '模板序列未找到以 M（Met）开始的有效 ORF 候选。');
  }

  if (!queryCandidates.length) {
    return makeNoCandidateResult(template, query, resolvedTemplateType, 'Query 序列未找到以 M（Met）开始的有效 ORF 候选。', targetCandidate);
  }

  const selection = selectBestCandidateAlignment([targetCandidate], queryCandidates);
  const best = selection.best;
  if (!best) {
    return makeNoCandidateResult(
      template,
      query,
      resolvedTemplateType,
      `未检出可靠的目标序列：固定模板 ORF 为 ${targetCandidate.protein.length} aa（${targetCandidate.frameLabel}）。比对需从双方首个 M（Met）开始，覆盖至少 50% 的目标、至少 ${Math.min(20, targetCandidate.protein.length)} aa，且一致率至少 50%；当前无法判断突变。使用整质粒时，可输入目标 CDS 或氨基酸模板明确指定目标。`,
      targetCandidate,
    );
  }

  const mutations = extractMutations(best.alignment, best.templateCandidate.protein, best.queryCandidate.protein);
  const topDebug = [
    'Template target uses substantial Met-anchored evidence; batch queries share one target ORF.',
    `Selected template candidate ${best.templateCandidate.id}, ${best.templateCandidate.protein.length} aa.`,
    `Selected query candidate ${best.queryCandidate.id}, ${best.queryCandidate.protein.length} aa.`,
    `Rank score ${best.rankScore.toFixed(2)} combines alignment score, coverage, gaps, mismatches, and Met-start preference.`,
    `Candidate search evaluated ${selection.evaluatedPairs} pair(s), rejected ${selection.rejectedPairs} failing Met anchoring or minimum target evidence, skipped ${selection.skippedPairs} by safe upper-bound pruning, reused ${selection.cachedPairs} cached alignment(s).`,
  ];

  return {
    id: `${template.name}-${query.name}-${crypto.randomUUID()}`,
    mode: 'BLASTX',
    status: 'matched',
    templateName: template.name,
    queryName: query.name,
    templateProteinUsed: best.templateCandidate.protein,
    queryProteinUsed: best.queryCandidate.protein,
    alignment: best.alignment,
    mutations,
    mutationSummary: formatMutationSummary(query.name, mutations),
    metadata: metadataFromAlignment(
      'BLASTX',
      resolvedTemplateType,
      detectedTemplateType,
      best.alignment,
      topDebug,
      best.templateCandidate,
      best.queryCandidate,
    ),
    warnings: best.alignment.score <= 0 ? [...warnings, '未找到可靠的翻译后局部比对窗口。'] : warnings,
  };
}

export function runBlastxStyleComparison(
  template: FastaRecord,
  query: FastaRecord,
  resolvedTemplateType: Exclude<TemplateType, 'Auto'>,
  fixedTarget?: OrfCandidate,
): ComparisonResult {
  if (fixedTarget) {
    return compareWithTarget(template, query, resolvedTemplateType, fixedTarget, queryOrfs(query));
  }
  return runBlastxBatchComparisons(template, [query], resolvedTemplateType)[0];
}

export function runBlastxBatchComparisons(
  template: FastaRecord,
  queries: FastaRecord[],
  resolvedTemplateType: Exclude<TemplateType, 'Auto'>,
): ComparisonResult[] {
  const templateCandidates = templateOrfs(template, resolvedTemplateType);
  // getOrfCandidates returns Met-started ORFs in descending protein length.
  const longest = templateCandidates[0];
  if (!longest) return queries.map((query) => compareWithTarget(template, query, resolvedTemplateType, undefined, []));
  const minimumTargetLength = Math.min(20, longest.protein.length);
  const eligibleTargets = templateCandidates.filter((candidate) => candidate.protein.length >= minimumTargetLength);
  const candidatesByQuery = queries.map(queryOrfs);
  let supported: CandidateAlignment | null = null;
  if (eligibleTargets.length > 1) {
    for (const candidates of candidatesByQuery) {
      const match = selectBestCandidateAlignment(eligibleTargets, candidates).best;
      if (match && (!supported || match.rankScore > supported.rankScore)) supported = match;
    }
  }
  const target = supported?.templateCandidate ?? longest;
  return queries.map((query, i) => compareWithTarget(template, query, resolvedTemplateType, target, candidatesByQuery[i]));
}
