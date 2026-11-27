import test from 'node:test';
import assert from 'node:assert/strict';
import { getOrfCandidates, reverseComplement } from './translation.ts';

test('a circular ORF translates identically at every file origin on either strand', () => {
  const coding = 'ATGCAATTTCGAGGTTAA'; // MQFRG and a stop codon
  for (const padding of ['CCCCCC', 'CCCCCCC', 'CCCCCCCC']) {
    const plasmid = coding + padding;
    for (let cut = 0; cut < plasmid.length; cut++) {
      const rotated = plasmid.slice(cut) + plasmid.slice(0, cut);
      for (const strand of ['+', '-'] as const) {
        const sequence = strand === '+' ? rotated : reverseComplement(rotated);
        const candidates = getOrfCandidates(sequence, true);
        const target = candidates.filter((candidate) => candidate.protein === 'MQFRG' && candidate.strand === strand);
        assert.equal(target.length, 1, `length ${plasmid.length}, cut ${cut}, strand ${strand}`);
        assert.equal(target[0].crossesOrigin, cut > 0 && cut < coding.length - 3);
        assert.ok(candidates.every((candidate) => candidate.protein.length * 3 <= plasmid.length));
      }
    }
  }
});

test('only a circular input can join a split start codon, even without an in-frame stop', () => {
  // An eight-base circle with its ATG split as A | TG can encode only two whole codons.
  const split = 'TGCCCGCA';
  assert.ok(!getOrfCandidates(split).some((candidate) => candidate.strand === '+' && candidate.metStart));
  const forward = getOrfCandidates(split, true).filter((candidate) => candidate.strand === '+');
  assert.deepEqual(forward.map((candidate) => candidate.protein), ['MP']);
  assert.equal(forward[0].crossesOrigin, true);
  for (const short of ['', 'A', 'TG']) assert.deepEqual(getOrfCandidates(short, true), []);
});
