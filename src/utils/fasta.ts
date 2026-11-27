import type { FastaParseResult, FastaRecord } from '../types';
import { hasSnapGeneSignature, parseSnapGeneDna } from './snapgene.ts';

const SUPPORTED_SEQUENCE_EXTENSIONS = /\.(fasta|fas|fa|mpfa|faa|pep|aa|fna|ffn|frn|cds|nt|fastq|fq|txt|seq|gb|gbk|genbank|embl|dna|ape)$/i;
const IUPAC_SEQUENCE_RUN = /[ACGTRYSWKMBDHVNUacgtryswkmbdhvnu]{24,}/g;
const GENERIC_ASSEMBLY_RECORD_NAME = /^(?:contig|scaffold|sequence|seq|record)\s*[_-]?\d+(?:\s+(?:circular|linear))?$/i;
const SAMPLE_NAMED_SINGLE_RECORD_FILE = /\.(?:genome|consensus(?:\.insert)?)\.(?:fasta|fas|fa|fna)$/i;
const VENDOR_PLASMID_FILE = /^[A-Za-z]*\d+-([A-Za-z0-9][A-Za-z0-9_-]*?)-G\d+_B\d+(?:-\d+)?\.plasmids\.(?:fasta|fas|fa|fna)$/i;

export function trimTerminalStopSymbol(sequence: string): string {
  return sequence.replace(/\*+$/g, '');
}

export function removeFastaHeaders(input: string): string {
  return input
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('>'))
    .join('');
}

export function sanitizeSequence(
  input: string,
  options: { trimTerminalStops?: boolean } = {},
): string {
  const withoutHeaders = removeFastaHeaders(input);
  const cleaned = withoutHeaders.replace(/[0-9\s]/g, '').toUpperCase();
  return options.trimTerminalStops ? trimTerminalStopSymbol(cleaned) : cleaned;
}

function sanitizeFastaBody(lines: string[]): string {
  return lines.join('').replace(/[0-9\s]/g, '').toUpperCase();
}

function fastaHeaderCircular(header: string): boolean | undefined {
  const field = header.match(/(?:^|[\s;[])(?:circular\s*=\s*(true|false)|topology\s*=\s*(circular|linear))(?=$|[\s;\]])/i);
  if (field) return /^(true|circular)$/i.test(field[1] ?? field[2]);
  const label = header.match(/(?:^|\s|\[)(circular|linear)\]?\s*$/i);
  return label ? label[1].toLowerCase() === 'circular' : undefined;
}

export function pastedFastaCircular(sequence: string): boolean | undefined {
  const header = sequence.match(/^\s*>([^\r\n]*)/);
  return header ? fastaHeaderCircular(header[1]) : undefined;
}

function fallbackName(sourceName?: string): string {
  if (!sourceName) return 'Sequence';
  const vendorSample = sourceName.match(VENDOR_PLASMID_FILE)?.[1];
  if (vendorSample) {
    // This vendor batch labels NEMO-m clones as MEMO-m in its filenames.
    return vendorSample.replace(/^MEMO(?=-m\d+$)/i, 'NEMO');
  }
  const withoutSequenceExtension = sourceName.replace(SUPPORTED_SEQUENCE_EXTENSIONS, '');
  return withoutSequenceExtension.replace(/\.(?:genome|consensus(?:\.insert)?|assembly|contigs?|scaffolds?)$/i, '') || 'Sequence';
}

function preferFilenameForKnownSingleRecord(records: FastaRecord[], sourceName?: string): FastaRecord[] {
  if (
    records.length !== 1 ||
    !sourceName ||
    (!SAMPLE_NAMED_SINGLE_RECORD_FILE.test(sourceName) &&
      !VENDOR_PLASMID_FILE.test(sourceName) &&
      !GENERIC_ASSEMBLY_RECORD_NAME.test(records[0].name))
  ) {
    return records;
  }
  return [{ ...records[0], name: fallbackName(sourceName) }];
}

function parseGenBank(text: string, sourceName?: string): FastaParseResult | null {
  const match = text.match(/(?:^|\n)\s*ORIGIN\s*\n([\s\S]*?)(?:\n\s*\/\/|\s*$)/i);
  if (!match) return null;

  const name =
    text.match(/(?:^|\n)\s*LOCUS\s+([^\s]+)/i)?.[1] ??
    text.match(/(?:^|\n)\s*VERSION\s+([^\s]+)/i)?.[1] ??
    fallbackName(sourceName);
  const sequence = match[1].replace(/[^A-Za-z]/g, '').toUpperCase();
  const topology = text.match(/^LOCUS\s+\S+\s+\d+\s+bp\b[^\r\n]*?\s(circular|linear)\b/im)?.[1];

  if (!sequence) {
    return { records: [], warnings: [], errors: ['GenBank 文件包含 ORIGIN，但未找到有效序列。'] };
  }

  return {
    records: [{ name, sequence, source: sourceName, circular: topology ? /^circular$/i.test(topology) : undefined }],
    warnings: [],
    errors: [],
  };
}

function parseEmbl(text: string, sourceName?: string): FastaParseResult | null {
  const match = text.match(/(?:^|\n)\s*SQ\s+[\s\S]*?\n([\s\S]*?)(?:\n\s*\/\/|\s*$)/i);
  if (!match) return null;

  const name = text.match(/(?:^|\n)\s*ID\s+([^;\s]+)/i)?.[1] ?? fallbackName(sourceName);
  const sequence = match[1].replace(/[^A-Za-z]/g, '').toUpperCase();
  const topology = text.match(/^ID\s+\S+[^\r\n]*?;\s*(circular|linear)\s*;/im)?.[1];

  if (!sequence) {
    return { records: [], warnings: [], errors: ['EMBL 文件包含 SQ 区段，但未找到有效序列。'] };
  }

  return {
    records: [{ name, sequence, source: sourceName, circular: topology ? /^circular$/i.test(topology) : undefined }],
    warnings: [],
    errors: [],
  };
}

function parseFastq(text: string, sourceName?: string): FastaParseResult | null {
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
  if (!lines.length || !lines[0].startsWith('@')) return null;

  const records: FastaRecord[] = [];
  const warnings: string[] = [];

  for (let index = 0; index + 3 < lines.length; index += 4) {
    const header = lines[index];
    const sequenceLine = lines[index + 1];
    const plus = lines[index + 2];
    if (!header.startsWith('@') || !plus.startsWith('+')) {
      warnings.push('FASTQ 记录结构不完整，已停止解析后续内容。');
      break;
    }

    const sequence = sanitizeSequence(sequenceLine);
    if (sequence) {
      records.push({
        name: header.slice(1).trim() || `${fallbackName(sourceName)} ${records.length + 1}`,
        sequence,
        source: sourceName,
      });
    }
  }

  return records.length
    ? { records, warnings, errors: [] }
    : { records: [], warnings, errors: ['未解析到有效 FASTQ 记录。'] };
}

function parseLongestSequenceRun(text: string, sourceName?: string): FastaParseResult | null {
  const runs = text.match(IUPAC_SEQUENCE_RUN);
  if (!runs?.length) return null;

  const sequence = runs
    .sort((a, b) => b.length - a.length)[0]
    .replace(/\s/g, '')
    .toUpperCase();

  return {
    records: [{ name: fallbackName(sourceName), sequence, source: sourceName }],
    warnings: [
      `${sourceName ?? 'Sequence file'} 使用了通用序列提取模式；建议从 ApE 导出 FASTA 或 GenBank。`,
    ],
    errors: [],
  };
}

export function parseFASTA(text: string, sourceName?: string): FastaParseResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  const normalized = text.replace(/\r\n/g, '\n').trim();

  if (!normalized) {
    return { records: [], warnings, errors: ['FASTA 文件为空。'] };
  }

  if (!normalized.includes('>')) {
    const sequence = sanitizeSequence(normalized);
    if (!sequence) {
      return { records: [], warnings, errors: ['未找到有效序列内容。'] };
    }
    return {
      records: [{ name: fallbackName(sourceName), sequence, source: sourceName }],
      warnings,
      errors,
    };
  }

  const records: FastaRecord[] = [];
  let activeName = '';
  let activeCircular: boolean | undefined;
  let activeLines: string[] = [];

  const flush = () => {
    if (!activeName) return;
    const sequence = sanitizeFastaBody(activeLines);
    if (!sequence) {
      warnings.push(`记录 ${activeName} 没有可用序列，已跳过。`);
      return;
    }
    records.push({ name: activeName, sequence, source: sourceName, circular: activeCircular });
  };

  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('>')) {
      flush();
      activeName = trimmed.slice(1).trim() || fallbackName(sourceName);
      activeCircular = fastaHeaderCircular(trimmed.slice(1).trim());
      activeLines = [];
    } else if (!activeName) {
      warnings.push('发现首个 FASTA header 前的内容，已忽略。');
    } else {
      activeLines.push(trimmed);
    }
  }

  flush();

  if (!records.length) {
    errors.push('未解析到有效 FASTA 记录。');
  }

  return { records: preferFilenameForKnownSingleRecord(records, sourceName), warnings, errors };
}

export function parseSequenceText(text: string, sourceName?: string): FastaParseResult {
  const normalized = text.replace(/\r\n/g, '\n').trim();

  if (!normalized) {
    return { records: [], warnings: [], errors: ['序列文件为空。'] };
  }

  if (/^\s*>/m.test(normalized)) {
    return parseFASTA(normalized, sourceName);
  }

  const fastq = parseFastq(normalized, sourceName);
  if (fastq) return fastq;

  const genBank = parseGenBank(normalized, sourceName);
  if (genBank) return genBank;

  const embl = parseEmbl(normalized, sourceName);
  if (embl) return embl;

  return parseFASTA(normalized, sourceName);
}

export async function readFastaFiles(files: FileList | File[]): Promise<FastaParseResult> {
  const allRecords: FastaRecord[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  for (const file of Array.from(files)) {
    const buffer = await file.arrayBuffer();
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
    const isSnapGene = hasSnapGeneSignature(buffer);
    const isDnaFile = /\.dna$/i.test(file.name);
    const isApeFile = /\.ape$/i.test(file.name);
    const hasStructuredText =
      /^\s*>/m.test(text) || /(?:^|\n)\s*ORIGIN\s*\n/i.test(text) || /(?:^|\n)\s*SQ\s+/i.test(text) || /^\s*@/m.test(text);
    let parsed: FastaParseResult;

    // Inspect the binary signature before text: annotation packets can contain
    // FASTA-looking text that must never replace the actual DNA packet.
    if (isSnapGene || (isDnaFile && (new Uint8Array(buffer)[0] === 0x09 ||
      (!hasStructuredText && !/^[ACGTRYSWKMBDHVNU\s0-9]+$/i.test(text))))) {
      try {
        parsed = {
          records: [{ name: fallbackName(file.name), ...parseSnapGeneDna(buffer), source: file.name }],
          warnings: [],
          errors: [],
        };
      } catch (error) {
        parsed = {
          records: [],
          warnings: [],
          errors: [error instanceof Error ? error.message : '无法解析 SnapGene 文件。'],
        };
      }
    } else if (isApeFile && !hasStructuredText) {
      const binaryText = new TextDecoder('latin1', { fatal: false }).decode(buffer);
      parsed =
        parseLongestSequenceRun(binaryText, file.name) ?? {
          records: [],
          warnings: [],
          errors: ['未能从 ApE 文件中提取序列；请从软件导出 FASTA 或 GenBank 后再上传。'],
        };
    } else {
      parsed = parseSequenceText(text, file.name);
    }

    allRecords.push(...parsed.records);
    warnings.push(...parsed.warnings);
    errors.push(...parsed.errors.map((error) => `${file.name}: ${error}`));
  }

  return { records: allRecords, warnings, errors };
}

export { SUPPORTED_SEQUENCE_EXTENSIONS };
