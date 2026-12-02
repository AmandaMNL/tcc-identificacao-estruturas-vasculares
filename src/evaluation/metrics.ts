import sharp from 'sharp';
import { boundsIoU, VESSEL_LABELS, type Bounds, type Point, type VesselLabel } from '../services/geometry.ts';

// Metricas de deteccao/segmentacao de vasos contra o gabarito COCO.
// - Deteccao: casamento guloso 1-para-1 por IoU de caixa (>= limiar), sem olhar a classe.
// - Classificacao: acuracia de classe entre os pares casados + matriz de confusao.
// - "Class-aware": TP so quando casa E a classe esta certa (metrica mais exigente).
// - Segmentacao: Dice/IoU de pixels entre a uniao dos poligonos do gabarito e a das predicoes.

export type GtVessel = { label: VesselLabel; bounds: Bounds; polygon: Point[] };
export type PredVessel = { label: VesselLabel; bounds: Bounds; confidence: number; polygon: Point[] };

export type ConfusionMatrix = Record<VesselLabel, Record<VesselLabel | 'missed', number>> & {
  false_positive: Record<VesselLabel, number>;
};

export type DetectionCounts = {
  gt: number;
  pred: number;
  tp: number;
  fp: number;
  fn: number;
  classAwareTp: number;
  matchedIoUSum: number;
  confusion: ConfusionMatrix;
};

export const emptyConfusion = (): ConfusionMatrix => {
  const matrix = {} as ConfusionMatrix;
  for (const gt of VESSEL_LABELS) {
    matrix[gt] = { 'not dilated vessel': 0, 'Intermediately dilated vessel': 0, 'highly dilated vessel': 0, missed: 0 };
  }
  matrix.false_positive = { 'not dilated vessel': 0, 'Intermediately dilated vessel': 0, 'highly dilated vessel': 0 };
  return matrix;
};

export const matchDetections = (gt: GtVessel[], pred: PredVessel[], iouThreshold: number) => {
  const candidates: Array<{ gi: number; pi: number; iou: number }> = [];
  gt.forEach((g, gi) => pred.forEach((p, pi) => {
    const iou = boundsIoU(g.bounds, p.bounds);
    if (iou >= iouThreshold) candidates.push({ gi, pi, iou });
  }));
  candidates.sort((a, b) => b.iou - a.iou);

  const usedGt = new Set<number>();
  const usedPred = new Set<number>();
  const pairs: typeof candidates = [];
  for (const candidate of candidates) {
    if (usedGt.has(candidate.gi) || usedPred.has(candidate.pi)) continue;
    usedGt.add(candidate.gi);
    usedPred.add(candidate.pi);
    pairs.push(candidate);
  }

  return {
    pairs,
    unmatchedGt: gt.map((_, index) => index).filter((index) => !usedGt.has(index)),
    unmatchedPred: pred.map((_, index) => index).filter((index) => !usedPred.has(index)),
  };
};

export const evaluateDetections = (gt: GtVessel[], pred: PredVessel[], iouThreshold: number): DetectionCounts => {
  const { pairs, unmatchedGt, unmatchedPred } = matchDetections(gt, pred, iouThreshold);
  const confusion = emptyConfusion();

  for (const pair of pairs) confusion[gt[pair.gi].label][pred[pair.pi].label] += 1;
  for (const index of unmatchedGt) confusion[gt[index].label].missed += 1;
  for (const index of unmatchedPred) confusion.false_positive[pred[index].label] += 1;

  return {
    gt: gt.length,
    pred: pred.length,
    tp: pairs.length,
    fp: unmatchedPred.length,
    fn: unmatchedGt.length,
    classAwareTp: pairs.filter((pair) => gt[pair.gi].label === pred[pair.pi].label).length,
    matchedIoUSum: pairs.reduce((sum, pair) => sum + pair.iou, 0),
    confusion,
  };
};

export const sumCounts = (list: DetectionCounts[]): DetectionCounts => {
  const total: DetectionCounts = { gt: 0, pred: 0, tp: 0, fp: 0, fn: 0, classAwareTp: 0, matchedIoUSum: 0, confusion: emptyConfusion() };
  for (const counts of list) {
    total.gt += counts.gt;
    total.pred += counts.pred;
    total.tp += counts.tp;
    total.fp += counts.fp;
    total.fn += counts.fn;
    total.classAwareTp += counts.classAwareTp;
    total.matchedIoUSum += counts.matchedIoUSum;
    for (const gt of VESSEL_LABELS) {
      for (const key of [...VESSEL_LABELS, 'missed'] as const) total.confusion[gt][key] += counts.confusion[gt][key];
      total.confusion.false_positive[gt] += counts.confusion.false_positive[gt];
    }
  }
  return total;
};

const ratio = (numerator: number, denominator: number) => (denominator > 0 ? numerator / denominator : 0);

export const summarizeCounts = (counts: DetectionCounts) => {
  const precision = ratio(counts.tp, counts.tp + counts.fp);
  const recall = ratio(counts.tp, counts.tp + counts.fn);
  const classAwarePrecision = ratio(counts.classAwareTp, counts.pred);
  const classAwareRecall = ratio(counts.classAwareTp, counts.gt);
  return {
    precision,
    recall,
    f1: ratio(2 * precision * recall, precision + recall),
    mean_matched_iou: ratio(counts.matchedIoUSum, counts.tp),
    class_accuracy_on_matched: ratio(counts.classAwareTp, counts.tp),
    class_aware_f1: ratio(2 * classAwarePrecision * classAwareRecall, classAwarePrecision + classAwareRecall),
  };
};

const polygonsToMask = async (polygons: Point[][], width: number, height: number, scale: number) => {
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const shapes = polygons
    .filter((polygon) => polygon.length >= 3)
    .map((polygon) => `<polygon points="${polygon.map((p) => `${(p.x * scale).toFixed(1)},${(p.y * scale).toFixed(1)}`).join(' ')}" fill="#fff"/>`)
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#000"/>${shapes}</svg>`;
  return sharp(Buffer.from(svg)).greyscale().raw().toBuffer();
};

/** Dice e IoU de pixels entre as unioes de poligonos (rasterizadas em escala reduzida). */
export const maskOverlap = async (gtPolygons: Point[][], predPolygons: Point[][], width: number, height: number, scale = 0.5) => {
  const [gtMask, predMask] = await Promise.all([
    polygonsToMask(gtPolygons, width, height, scale),
    polygonsToMask(predPolygons, width, height, scale),
  ]);
  let intersection = 0;
  let gtArea = 0;
  let predArea = 0;
  for (let index = 0; index < gtMask.length; index += 1) {
    const g = gtMask[index] > 127;
    const p = predMask[index] > 127;
    if (g) gtArea += 1;
    if (p) predArea += 1;
    if (g && p) intersection += 1;
  }
  return {
    intersection,
    gtArea,
    predArea,
    dice: gtArea + predArea > 0 ? (2 * intersection) / (gtArea + predArea) : 1,
    iou: gtArea + predArea - intersection > 0 ? intersection / (gtArea + predArea - intersection) : 1,
  };
};
