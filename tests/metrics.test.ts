import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateDetections, maskOverlap, summarizeCounts, sumCounts, type GtVessel, type PredVessel } from '../src/evaluation/metrics.ts';
import { ellipseFromBounds, type Bounds } from '../src/services/geometry.ts';

const box = (minX: number, minY: number, maxX: number, maxY: number): Bounds => ({ minX, minY, maxX, maxY });
const rect = (b: Bounds) => [
  { x: b.minX, y: b.minY }, { x: b.maxX, y: b.minY }, { x: b.maxX, y: b.maxY }, { x: b.minX, y: b.maxY },
];

const gt: GtVessel[] = [
  { label: 'not dilated vessel', bounds: box(0, 0, 10, 10), polygon: rect(box(0, 0, 10, 10)) },
  { label: 'highly dilated vessel', bounds: box(50, 50, 70, 70), polygon: rect(box(50, 50, 70, 70)) },
  { label: 'Intermediately dilated vessel', bounds: box(100, 0, 120, 20), polygon: rect(box(100, 0, 120, 20)) },
];

test('casamento por IoU conta TP/FP/FN e confusao de classe', () => {
  const pred: PredVessel[] = [
    { label: 'not dilated vessel', bounds: box(0, 0, 10, 10), confidence: 0.9, polygon: [] }, // TP, classe certa
    { label: 'Intermediately dilated vessel', bounds: box(51, 51, 70, 70), confidence: 0.8, polygon: [] }, // TP, classe errada
    { label: 'not dilated vessel', bounds: box(300, 300, 310, 310), confidence: 0.4, polygon: [] }, // FP
  ];

  const counts = evaluateDetections(gt, pred, 0.5);
  assert.equal(counts.tp, 2);
  assert.equal(counts.fp, 1);
  assert.equal(counts.fn, 1);
  assert.equal(counts.classAwareTp, 1);
  assert.equal(counts.confusion['highly dilated vessel']['Intermediately dilated vessel'], 1);
  assert.equal(counts.confusion['Intermediately dilated vessel'].missed, 1);
  assert.equal(counts.confusion.false_positive['not dilated vessel'], 1);

  const summary = summarizeCounts(sumCounts([counts]));
  assert.equal(summary.precision, 2 / 3);
  assert.equal(summary.recall, 2 / 3);
  assert.equal(summary.class_accuracy_on_matched, 0.5);
});

test('cada gabarito casa com no maximo uma predicao', () => {
  const pred: PredVessel[] = [
    { label: 'not dilated vessel', bounds: box(0, 0, 10, 10), confidence: 0.9, polygon: [] },
    { label: 'not dilated vessel', bounds: box(0, 0, 10, 9), confidence: 0.8, polygon: [] },
  ];
  const counts = evaluateDetections(gt.slice(0, 1), pred, 0.5);
  assert.equal(counts.tp, 1);
  assert.equal(counts.fp, 1);
});

test('Dice de mascara: identico = 1, disjunto = 0, elipse < 1', async () => {
  const polygons = gt.map((g) => g.polygon);
  assert.equal((await maskOverlap(polygons, polygons, 200, 100, 1)).dice, 1);
  assert.equal((await maskOverlap(polygons, [rect(box(150, 50, 190, 90))], 200, 100, 1)).dice, 0);

  const ellipses = gt.map((g) => ellipseFromBounds(g.bounds));
  const dice = (await maskOverlap(polygons, ellipses, 200, 100, 1)).dice;
  assert.ok(dice > 0.75 && dice < 1, `dice=${dice}`);
});
