import path from 'node:path';
import neo4j, { type Session } from 'neo4j-driver';
import sharp from 'sharp';
import config from '../config.ts';
import { Neo4jService } from './neo4j.service.ts';
import { VESSEL_CATEGORY_IDS, type Box2d, type VesselLabel } from './geometry.ts';

export type EncodedImage = { base64: string; mimeType: string };

export type ExampleVessel = { id: number; label: VesselLabel; box_2d: Box2d };

export type RagExample = {
  imageId: string;
  patient: string;
  similarity: number;
  width: number;
  height: number;
  image: EncodedImage;
  vessels: ExampleVessel[];
};

export type GalleryCrop = {
  label: VesselLabel;
  imageId: string;
  diameterUm: number;
  image: EncodedImage;
};

export type CategoryStats = {
  id: number;
  name: string;
  annotationCount: number;
  diameterUm: { p10: number; p50: number; p90: number };
  aspectRatio: { p50: number; p90: number };
};

export type RagContextResult = {
  examples: RagExample[];
  gallery: GalleryCrop[];
  categoryStats: CategoryStats[];
  /** Resumo textual do que foi recuperado (vai para o estado e para o modo sem imagem). */
  promptContext: string;
};

export type RagRetriever = Pick<RagService, 'getImageContext'>;

const ROOT = process.cwd();
const CANDIDATE_POOL = 12;

const toNumber = (value: unknown): number => (neo4j.isInt(value) ? value.toNumber() : Number(value ?? 0));

const encodeJpeg = async (pipeline: ReturnType<typeof sharp>, quality: number): Promise<EncodedImage> => ({
  base64: (await pipeline.jpeg({ quality }).toBuffer()).toString('base64'),
  mimeType: 'image/jpeg',
});

const resolveDataPath = (relativePath: string) => path.resolve(ROOT, relativePath);

/** Recorte do vaso com margem (contexto ao redor ajuda a ver o anel/lúmen). */
const cropVessel = async (rawPath: string, bbox: number[], width: number, height: number): Promise<EncodedImage> => {
  const [x, y, w, h] = bbox;
  const side = Math.max(96, Math.max(w, h) * 2);
  const left = Math.max(0, Math.round(x + w / 2 - side / 2));
  const top = Math.max(0, Math.round(y + h / 2 - side / 2));
  const cropWidth = Math.max(1, Math.min(width - left, Math.round(side)));
  const cropHeight = Math.max(1, Math.min(height - top, Math.round(side)));

  return encodeJpeg(
    sharp(resolveDataPath(rawPath), { failOn: 'none' })
      .extract({ left, top, width: cropWidth, height: cropHeight })
      .resize({ width: 224, height: 224, fit: 'inside' }),
    90,
  );
};

/** Escolhe ate `count` candidatos priorizando pacientes diferentes (o paciente de teste e inedito). */
const pickDiverse = <T extends { patient: string }>(candidates: T[], count: number): T[] => {
  const picked: T[] = [];
  const seenPatients = new Set<string>();
  for (const candidate of candidates) {
    if (picked.length >= count) break;
    if (!seenPatients.has(candidate.patient)) {
      picked.push(candidate);
      seenPatients.add(candidate.patient);
    }
  }
  for (const candidate of candidates) {
    if (picked.length >= count) break;
    if (!picked.includes(candidate)) picked.push(candidate);
  }
  return picked;
};

export class RagService {
  private readonly neo4jService: Neo4jService;

  constructor(neo4jService = new Neo4jService()) {
    this.neo4jService = neo4jService;
  }

  async close(): Promise<void> {
    await this.neo4jService.close();
  }

  async getImageContext(embedding: number[], topK = config.topK): Promise<RagContextResult> {
    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new Error('imageEmbedding e obrigatorio para a busca no RAG.');
    }

    const exampleCount = Math.max(0, Math.min(4, Math.trunc(topK)));
    const session = this.neo4jService.createSession();

    try {
      const candidates = await this.findSimilarImages(session, embedding);
      if (candidates.length === 0) {
        throw new Error('Nenhuma imagem com embedding no Neo4j. Rode `npm run neo4j:seed`.');
      }

      const selected = pickDiverse(candidates, exampleCount);
      const categoryStats = await this.getCategoryStats(session);
      const vesselsByImage = await this.getVesselsByImage(session, selected.map((c) => c.id));

      const examples: RagExample[] = await Promise.all(selected.map(async (candidate) => ({
        imageId: candidate.id,
        patient: candidate.patient,
        similarity: candidate.score,
        width: candidate.width,
        height: candidate.height,
        image: await encodeJpeg(
          sharp(resolveDataPath(candidate.rawPath), { failOn: 'none' })
            .resize({ width: config.exampleImageMaxSide, height: config.exampleImageMaxSide, fit: 'inside' }),
          85,
        ),
        vessels: vesselsByImage.get(candidate.id) ?? [],
      })));

      const gallery = await this.getGallery(
        session,
        candidates.slice(0, 6).map((c) => c.id),
        Math.max(0, Math.trunc(config.ragGalleryPerClass)),
      );

      return {
        examples,
        gallery,
        categoryStats,
        promptContext: JSON.stringify({
          retrieval: 'vector_index:image_embedding (cosseno)',
          examples: examples.map((example) => ({
            image: example.imageId,
            similarity: Number(example.similarity.toFixed(4)),
            vessels: example.vessels.length,
          })),
          gallery: gallery.map((crop) => ({ label: crop.label, image: crop.imageId })),
          category_stats: categoryStats,
        }),
      };
    } finally {
      await session.close();
    }
  }

  private async findSimilarImages(session: Session, embedding: number[]) {
    const params = { embedding, k: neo4j.int(CANDIDATE_POOL) };
    const returnClause = `
      WHERE i.vessel_count > 0
      RETURN i.id AS id, i.patient AS patient, i.raw_path AS rawPath,
             i.width AS width, i.height AS height, score
      ORDER BY score DESC
    `;

    let result;
    try {
      result = await session.executeRead((tx) => tx.run(`
        CALL db.index.vector.queryNodes('image_embedding', $k, $embedding) YIELD node AS i, score
        ${returnClause}
      `, params));
    } catch (error) {
      // Sem indice vetorial (ex.: seed antigo): cosseno por forca bruta (poucas dezenas de imagens).
      console.warn('[rag] Indice vetorial indisponivel, usando busca exaustiva:', (error as Error).message);
      result = await session.executeRead((tx) => tx.run(`
        MATCH (i:Image) WHERE i.embedding IS NOT NULL
        WITH i, vector.similarity.cosine(i.embedding, $embedding) AS score
        ${returnClause}
        LIMIT $k
      `, params));
    }

    return result.records.map((record) => ({
      id: String(record.get('id')),
      patient: String(record.get('patient')),
      rawPath: String(record.get('rawPath')),
      width: toNumber(record.get('width')),
      height: toNumber(record.get('height')),
      score: toNumber(record.get('score')),
    }));
  }

  private async getCategoryStats(session: Session): Promise<CategoryStats[]> {
    const result = await session.executeRead((tx) => tx.run('MATCH (c:Category) RETURN c ORDER BY c.id'));
    return result.records.map((record) => {
      const c = record.get('c').properties as Record<string, unknown>;
      return {
        id: toNumber(c.id),
        name: String(c.name),
        annotationCount: toNumber(c.annotation_count),
        diameterUm: { p10: toNumber(c.diameter_um_p10), p50: toNumber(c.diameter_um_p50), p90: toNumber(c.diameter_um_p90) },
        aspectRatio: { p50: toNumber(c.aspect_ratio_p50), p90: toNumber(c.aspect_ratio_p90) },
      };
    });
  }

  private async getVesselsByImage(session: Session, imageIds: string[]): Promise<Map<string, ExampleVessel[]>> {
    const result = await session.executeRead((tx) => tx.run(`
      MATCH (a:Annotation {is_vessel: true})-[:BELONGS_TO_IMAGE]->(i:Image)
      WHERE i.id IN $imageIds
      MATCH (a)-[:HAS_CATEGORY]->(c:Category)
      RETURN i.id AS imageId, a.id AS id, c.id AS categoryId, a.box_2d AS box
      ORDER BY i.id, a.box_2d[0], a.box_2d[1]
    `, { imageIds }));

    const byImage = new Map<string, ExampleVessel[]>();
    for (const record of result.records) {
      const imageId = String(record.get('imageId'));
      const label = VESSEL_CATEGORY_IDS[toNumber(record.get('categoryId'))];
      if (!label) continue;
      const list = byImage.get(imageId) ?? [];
      list.push({
        id: list.length + 1,
        label,
        box_2d: (record.get('box') as unknown[]).map(toNumber) as Box2d,
      });
      byImage.set(imageId, list);
    }
    return byImage;
  }

  /** Vasos tipicos de cada classe (diametro proximo da mediana), preferindo as imagens mais semelhantes. */
  private async getGallery(session: Session, preferredImageIds: string[], perClass: number): Promise<GalleryCrop[]> {
    if (perClass === 0) return [];

    const crops: GalleryCrop[] = [];
    for (const [categoryId, label] of Object.entries(VESSEL_CATEGORY_IDS)) {
      const result = await session.executeRead((tx) => tx.run(`
        MATCH (c:Category {id: $categoryId})<-[:HAS_CATEGORY]-(a:Annotation)-[:BELONGS_TO_IMAGE]->(i:Image)
        // Pontuacao: distancia (um) ate a mediana da classe + 10 um de penalidade fora das imagens preferidas.
        WITH a, i,
             abs(a.diameter_um - c.diameter_um_p50)
               + CASE WHEN i.id IN $preferred THEN 0 ELSE 10 END AS score
        ORDER BY score
        WITH i, collect({bbox: a.bbox_px_json, diameter: a.diameter_um, score: score})[0] AS best
        RETURN i.id AS imageId, i.raw_path AS rawPath, i.width AS width, i.height AS height, best
        ORDER BY best.score
        LIMIT $limit
      `, { categoryId: neo4j.int(Number(categoryId)), preferred: preferredImageIds, limit: neo4j.int(perClass) }));

      for (const record of result.records) {
        const best = record.get('best') as { bbox: string; diameter: unknown };
        crops.push({
          label,
          imageId: String(record.get('imageId')),
          diameterUm: Math.round(toNumber(best.diameter)),
          image: await cropVessel(
            String(record.get('rawPath')),
            JSON.parse(best.bbox) as number[],
            toNumber(record.get('width')),
            toNumber(record.get('height')),
          ),
        });
      }
    }
    return crops;
  }
}
