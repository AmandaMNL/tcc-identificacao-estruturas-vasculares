import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { flatToPoints, type Point } from './geometry.ts';

// Carrega o subconjunto local do HEV-finder: manifestos por paciente + COCO.
// Usado pelo seed (RAG) e pelo script de avaliacao, para que ambos vejam exatamente
// os mesmos dados e o mesmo paciente de holdout.

type CocoImage = { id: number; file_name: string; width: number; height: number };
type CocoAnnotation = {
  id: number;
  image_id: number;
  category_id: number;
  bbox: number[];
  area: number;
  segmentation: number[][];
};
type CocoCategory = { id: number; name: string; supercategory?: string };
type CocoFile = { images: CocoImage[]; annotations: CocoAnnotation[]; categories: CocoCategory[] };

type ManifestEntry = {
  id: number;
  key?: number;
  file_name: string;
  width: number;
  height: number;
  mpp?: number;
  global_x?: number;
  global_y?: number;
};

export type DatasetAnnotation = {
  id: number;
  categoryId: number;
  categoryName: string;
  bbox: number[]; // COCO [x, y, w, h] em pixels
  area: number;
  polygon: Point[]; // pixels
};

export type DatasetImage = {
  /** Caminho relativo local, ex.: DCIS/Patient_002/10.png (id estavel no Neo4j). */
  id: string;
  cocoId: string;
  patient: string;
  rawPath: string;
  labeledPath: string | null;
  width: number;
  height: number;
  mpp: number;
  globalX: number | null;
  globalY: number | null;
  annotations: DatasetAnnotation[];
};

export type Dataset = {
  categories: CocoCategory[];
  images: DatasetImage[];
  /** Todas as anotacoes do COCO (inclusive de imagens sem binario local), para estatisticas. */
  allAnnotations: Array<CocoAnnotation & { imageHeldOut: boolean }>;
};

const ROOT = process.cwd();
const COCO_PATH = path.resolve(ROOT, 'data/annotations/COCO_annotations.json');
const MANIFEST_ROOT = path.resolve(ROOT, 'data/annotations/DCIS');
const DEFAULT_MPP = 0.5;

export const getHeldOutPatients = (): Set<string> => new Set(
  (process.env.RAG_HOLDOUT_PATIENTS ?? 'Patient_001')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
);

let cachedDataset: Dataset | null = null;

export const loadDataset = (): Dataset => {
  if (cachedDataset) return cachedDataset;

  const coco = JSON.parse(readFileSync(COCO_PATH, 'utf-8')) as CocoFile;
  const categoryById = new Map(coco.categories.map((category) => [category.id, category]));
  const cocoImageById = new Map(coco.images.map((image) => [image.id, image]));
  const annotationsByImage = new Map<number, CocoAnnotation[]>();
  for (const annotation of coco.annotations) {
    const list = annotationsByImage.get(annotation.image_id) ?? [];
    list.push(annotation);
    annotationsByImage.set(annotation.image_id, list);
  }

  const images: DatasetImage[] = [];
  const patients = existsSync(MANIFEST_ROOT) ? readdirSync(MANIFEST_ROOT).sort() : [];

  for (const patient of patients) {
    const manifestPath = path.join(MANIFEST_ROOT, patient, `DCIS.${patient}.2.json`);
    if (!existsSync(manifestPath)) continue;

    for (const entry of JSON.parse(readFileSync(manifestPath, 'utf-8')) as ManifestEntry[]) {
      const relative = path.posix.join('DCIS', patient, entry.file_name);
      const rawPath = path.resolve(ROOT, 'data/imagesRaw', relative);
      const cocoImage = cocoImageById.get(entry.id);
      if (!existsSync(rawPath) || !cocoImage) continue;

      const baseName = path.basename(entry.file_name, path.extname(entry.file_name));
      const labeledPath = path.resolve(ROOT, 'data/images/DCIS', patient, `${baseName}_rgb_labels.png`);

      images.push({
        id: relative,
        cocoId: String(entry.id),
        patient,
        rawPath,
        labeledPath: existsSync(labeledPath) ? labeledPath : null,
        width: cocoImage.width,
        height: cocoImage.height,
        mpp: entry.mpp ?? DEFAULT_MPP,
        globalX: entry.global_x ?? null,
        globalY: entry.global_y ?? null,
        annotations: (annotationsByImage.get(entry.id) ?? []).map((annotation) => ({
          id: annotation.id,
          categoryId: annotation.category_id,
          categoryName: categoryById.get(annotation.category_id)?.name ?? String(annotation.category_id),
          bbox: annotation.bbox,
          area: annotation.area,
          polygon: flatToPoints(annotation.segmentation?.[0] ?? []),
        })),
      });
    }
  }

  const heldOut = getHeldOutPatients();
  const heldOutCocoIds = new Set(images.filter((image) => heldOut.has(image.patient)).map((image) => Number(image.cocoId)));

  cachedDataset = {
    categories: coco.categories,
    images,
    allAnnotations: coco.annotations.map((annotation) => ({
      ...annotation,
      imageHeldOut: heldOutCocoIds.has(annotation.image_id),
    })),
  };

  return cachedDataset;
};
