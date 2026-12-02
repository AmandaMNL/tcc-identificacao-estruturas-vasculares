// Utilitarios geometricos compartilhados por seed, RAG, overlay e avaliacao.
// Convencao de saida do LLM: box_2d = [ymin, xmin, ymax, xmax] normalizado 0-1000
// (formato nativo de deteccao do Gemini), origem no canto superior esquerdo.

export type Point = { x: number; y: number };
export type Box2d = [number, number, number, number];
export type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

export const NORMALIZED_SCALE = 1000;

export const VESSEL_LABELS = [
  'not dilated vessel',
  'Intermediately dilated vessel',
  'highly dilated vessel',
] as const;

export type VesselLabel = (typeof VESSEL_LABELS)[number];

export const VESSEL_CATEGORY_IDS: Record<number, VesselLabel> = {
  1: 'not dilated vessel',
  2: 'Intermediately dilated vessel',
  3: 'highly dilated vessel',
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Aceita rotulos com variacao de caixa/espacos e devolve o rotulo canonico do dataset. */
export const canonicalVesselLabel = (label?: string): VesselLabel | null => {
  const normalized = (label ?? '').trim().toLowerCase();
  if (normalized.startsWith('not')) return 'not dilated vessel';
  if (normalized.startsWith('intermediate')) return 'Intermediately dilated vessel';
  if (normalized.startsWith('highly')) return 'highly dilated vessel';
  return null;
};

export const flatToPoints = (flat: number[]): Point[] => {
  const points: Point[] = [];
  for (let index = 0; index + 1 < flat.length; index += 2) {
    points.push({ x: flat[index], y: flat[index + 1] });
  }
  return points;
};

export const polygonArea = (points: Point[]): number => {
  if (points.length < 3) return 0;
  let area = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    area += current.x * next.y - next.x * current.y;
  }
  return Math.abs(area / 2);
};

export const pointsBounds = (points: Point[]): Bounds => ({
  minX: Math.min(...points.map((p) => p.x)),
  minY: Math.min(...points.map((p) => p.y)),
  maxX: Math.max(...points.map((p) => p.x)),
  maxY: Math.max(...points.map((p) => p.y)),
});

/** COCO bbox [x, y, w, h] em pixels -> Bounds. */
export const cocoBboxToBounds = ([x, y, w, h]: number[]): Bounds => ({
  minX: x,
  minY: y,
  maxX: x + w,
  maxY: y + h,
});

export const boundsToBox2d = (bounds: Bounds, width: number, height: number): Box2d => [
  Math.round(clamp((bounds.minY / height) * NORMALIZED_SCALE, 0, NORMALIZED_SCALE)),
  Math.round(clamp((bounds.minX / width) * NORMALIZED_SCALE, 0, NORMALIZED_SCALE)),
  Math.round(clamp((bounds.maxY / height) * NORMALIZED_SCALE, 0, NORMALIZED_SCALE)),
  Math.round(clamp((bounds.maxX / width) * NORMALIZED_SCALE, 0, NORMALIZED_SCALE)),
];

/** Corrige caixas invertidas/fora da faixa devolvidas pelo modelo. */
export const sanitizeBox2d = (box: number[]): Box2d | null => {
  if (!Array.isArray(box) || box.length !== 4 || box.some((value) => !Number.isFinite(value))) {
    return null;
  }
  const [a, b, c, d] = box.map((value) => clamp(value, 0, NORMALIZED_SCALE));
  const sanitized: Box2d = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  if (sanitized[2] - sanitized[0] < 1 || sanitized[3] - sanitized[1] < 1) {
    return null;
  }
  return sanitized;
};

export const box2dToBounds = ([ymin, xmin, ymax, xmax]: Box2d, width: number, height: number): Bounds => ({
  minX: (xmin / NORMALIZED_SCALE) * width,
  minY: (ymin / NORMALIZED_SCALE) * height,
  maxX: (xmax / NORMALIZED_SCALE) * width,
  maxY: (ymax / NORMALIZED_SCALE) * height,
});

export const normalizePoint = (point: Point, width: number, height: number): Point => ({
  x: Math.round(clamp((point.x / width) * NORMALIZED_SCALE, 0, NORMALIZED_SCALE)),
  y: Math.round(clamp((point.y / height) * NORMALIZED_SCALE, 0, NORMALIZED_SCALE)),
});

export const denormalizePoint = (point: Point, width: number, height: number): Point => ({
  x: (point.x / NORMALIZED_SCALE) * width,
  y: (point.y / NORMALIZED_SCALE) * height,
});

export const boundsIoU = (a: Bounds, b: Bounds): number => {
  const ix = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX));
  const iy = Math.max(0, Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY));
  const intersection = ix * iy;
  const areaA = Math.max(0, a.maxX - a.minX) * Math.max(0, a.maxY - a.minY);
  const areaB = Math.max(0, b.maxX - b.minX) * Math.max(0, b.maxY - b.minY);
  const union = areaA + areaB - intersection;
  return union > 0 ? intersection / union : 0;
};

/** Elipse inscrita na caixa: aproximacao razoavel para o contorno de um vaso. */
export const ellipseFromBounds = (bounds: Bounds, steps = 24): Point[] => {
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  const rx = Math.max(1, (bounds.maxX - bounds.minX) / 2);
  const ry = Math.max(1, (bounds.maxY - bounds.minY) / 2);
  return Array.from({ length: steps }, (_, index) => {
    const angle = (Math.PI * 2 * index) / steps;
    return { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry };
  });
};

const perpendicularDistance = (point: Point, start: Point, end: Point): number => {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return Math.hypot(point.x - start.x, point.y - start.y);
  return Math.abs(dy * point.x - dx * point.y + end.x * start.y - end.y * start.x) / length;
};

const ramerDouglasPeucker = (points: Point[], epsilon: number): Point[] => {
  if (points.length < 3) return points;
  let maxDistance = 0;
  let maxIndex = 0;
  const end = points.length - 1;
  for (let index = 1; index < end; index += 1) {
    const distance = perpendicularDistance(points[index], points[0], points[end]);
    if (distance > maxDistance) {
      maxDistance = distance;
      maxIndex = index;
    }
  }
  if (maxDistance <= epsilon) return [points[0], points[end]];
  const left = ramerDouglasPeucker(points.slice(0, maxIndex + 1), epsilon);
  const right = ramerDouglasPeucker(points.slice(maxIndex), epsilon);
  return [...left.slice(0, -1), ...right];
};

/** Simplifica um poligono ate no maximo `maxPoints` vertices (RDP com epsilon crescente). */
export const simplifyPolygon = (points: Point[], maxPoints = 16): Point[] => {
  if (points.length <= maxPoints) return points;
  const bounds = pointsBounds(points);
  let epsilon = Math.max(0.5, Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) * 0.01);
  let simplified = ramerDouglasPeucker(points, epsilon);
  while (simplified.length > maxPoints) {
    epsilon *= 1.5;
    simplified = ramerDouglasPeucker(points, epsilon);
  }
  return simplified.length >= 3 ? simplified : points.slice(0, maxPoints);
};
