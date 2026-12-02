import { readFileSync } from 'node:fs';
import path from 'node:path';
import neo4j from 'neo4j-driver';
import { Neo4jService } from './neo4j.service.ts';
import { getHeldOutPatients, loadDataset, type DatasetImage } from './dataset.ts';
import { computeImageEmbedding, EMBEDDING_VERSION } from './vision.features.ts';
import {
  boundsToBox2d,
  cocoBboxToBounds,
  normalizePoint,
  simplifyPolygon,
  VESSEL_CATEGORY_IDS,
} from './geometry.ts';

// Modelo do grafo:
//   (:Patient {id})<-[:FROM_PATIENT]-(:Image {id, embedding, contagens por classe, ...})
//   (:Annotation {box_2d, polygon_norm_json, area_px, ...})-[:BELONGS_TO_IMAGE]->(:Image)
//   (:Annotation)-[:HAS_CATEGORY]->(:Category {estatisticas de tamanho})
// Indice vetorial `image_embedding` (cosseno) para a busca de imagens semelhantes.
// O paciente de holdout (RAG_HOLDOUT_PATIENTS, padrao Patient_001) NAO entra no grafo:
// ele e o conjunto de teste do script de avaliacao.

const BATCH_SIZE = Number(process.env.NEO4J_SEED_BATCH_SIZE ?? 300);
const MAX_POLYGON_POINTS = 16;

const percentile = (sorted: number[], p: number) => (sorted.length === 0
  ? 0
  : sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))]);

const equivalentDiameterUm = (areaPx: number, mpp: number) => 2 * Math.sqrt(areaPx / Math.PI) * mpp;

const buildImageRow = async (image: DatasetImage) => {
  const embedding = await computeImageEmbedding(readFileSync(image.rawPath));
  const countByCategory = (categoryId: number) => image.annotations.filter((a) => a.categoryId === categoryId).length;
  const ccl21Area = image.annotations.filter((a) => a.categoryId === 4).reduce((sum, a) => sum + a.area, 0);

  return {
    id: image.id,
    coco_id: image.cocoId,
    patient: image.patient,
    // Caminhos ficam relativos a raiz do projeto (o RAG resolve a partir de process.cwd()).
    raw_path: path.relative(process.cwd(), image.rawPath).replaceAll('\\', '/'),
    width: image.width,
    height: image.height,
    mpp: image.mpp,
    global_x: image.globalX,
    global_y: image.globalY,
    embedding,
    embedding_version: EMBEDDING_VERSION,
    count_not_dilated: countByCategory(1),
    count_intermediate: countByCategory(2),
    count_highly_dilated: countByCategory(3),
    vessel_count: countByCategory(1) + countByCategory(2) + countByCategory(3),
    ccl21_area_ratio: Math.min(1, ccl21Area / (image.width * image.height)),
  };
};

const buildAnnotationRows = (image: DatasetImage) => image.annotations.map((annotation) => {
  const bounds = cocoBboxToBounds(annotation.bbox);
  const simplified = simplifyPolygon(annotation.polygon, MAX_POLYGON_POINTS)
    .map((point) => normalizePoint(point, image.width, image.height));

  return {
    id: neo4j.int(annotation.id),
    image_id: image.id,
    category_id: neo4j.int(annotation.categoryId),
    is_vessel: annotation.categoryId in VESSEL_CATEGORY_IDS,
    box_2d: boundsToBox2d(bounds, image.width, image.height),
    bbox_px_json: JSON.stringify(annotation.bbox.map((value) => Math.round(value))),
    polygon_norm_json: JSON.stringify(simplified),
    centroid_x: Math.round(((bounds.minX + bounds.maxX) / 2 / image.width) * 1000),
    centroid_y: Math.round(((bounds.minY + bounds.maxY) / 2 / image.height) * 1000),
    area_px: annotation.area,
    area_ratio: annotation.area / (image.width * image.height),
    diameter_um: equivalentDiameterUm(annotation.area, image.mpp),
  };
});

const buildCategoryRows = (dataset: ReturnType<typeof loadDataset>) => dataset.categories.map((category) => {
  // Estatisticas sobre TODO o COCO (608 imagens), excluindo o paciente de holdout.
  const annotations = dataset.allAnnotations.filter((a) => a.category_id === category.id && !a.imageHeldOut);
  const diameters = annotations.map((a) => equivalentDiameterUm(a.area, 0.5)).sort((x, y) => x - y);
  const aspects = annotations
    .map((a) => Math.max(a.bbox[2], a.bbox[3]) / Math.max(1, Math.min(a.bbox[2], a.bbox[3])))
    .sort((x, y) => x - y);

  return {
    id: neo4j.int(category.id),
    name: category.name,
    supercategory: category.supercategory ?? null,
    annotation_count: annotations.length,
    diameter_um_p10: Math.round(percentile(diameters, 0.1)),
    diameter_um_p50: Math.round(percentile(diameters, 0.5)),
    diameter_um_p90: Math.round(percentile(diameters, 0.9)),
    aspect_ratio_p50: Math.round(percentile(aspects, 0.5) * 100) / 100,
    aspect_ratio_p90: Math.round(percentile(aspects, 0.9) * 100) / 100,
  };
});

const main = async () => {
  const dataset = loadDataset();
  const heldOut = getHeldOutPatients();
  const seededImages = dataset.images.filter((image) => !heldOut.has(image.patient));
  const neo4jService = new Neo4jService();

  await neo4jService.verifyConnectivity();
  const session = neo4jService.createSession();

  try {
    // O seed reconstroi o grafo inteiro: remove tambem nos do modelo antigo (Tile, sig_*).
    await neo4jService.executeWrite(session, `
      MATCH (n) WHERE n:Image OR n:Annotation OR n:Category OR n:Tile OR n:Patient
      DETACH DELETE n
    `);
    await neo4jService.executeWrite(session, 'DROP INDEX image_embedding IF EXISTS');
    console.log(`[seed] Holdout: ${[...heldOut].join(', ')} | imagens no RAG=${seededImages.length} de ${dataset.images.length}`);

    for (const statement of [
      'CREATE CONSTRAINT image_id IF NOT EXISTS FOR (n:Image) REQUIRE n.id IS UNIQUE',
      'CREATE CONSTRAINT annotation_id IF NOT EXISTS FOR (n:Annotation) REQUIRE n.id IS UNIQUE',
      'CREATE CONSTRAINT category_id IF NOT EXISTS FOR (n:Category) REQUIRE n.id IS UNIQUE',
      'CREATE CONSTRAINT patient_id IF NOT EXISTS FOR (n:Patient) REQUIRE n.id IS UNIQUE',
      'CREATE INDEX annotation_vessel IF NOT EXISTS FOR (n:Annotation) ON (n.is_vessel)',
    ]) {
      await neo4jService.executeWrite(session, statement);
    }

    await neo4jService.runBatched(session, `
      UNWIND $rows AS row
      MERGE (c:Category {id: row.id})
      SET c += row
    `, buildCategoryRows(dataset), { batchSize: BATCH_SIZE, label: 'categorias' });

    const imageRows = await Promise.all(seededImages.map(buildImageRow));
    await neo4jService.runBatched(session, `
      UNWIND $rows AS row
      MERGE (p:Patient {id: row.patient})
      MERGE (i:Image {id: row.id})
      SET i += row
      MERGE (i)-[:FROM_PATIENT]->(p)
    `, imageRows, { batchSize: BATCH_SIZE, label: 'imagens' });

    await neo4jService.runBatched(session, `
      UNWIND $rows AS row
      MATCH (i:Image {id: row.image_id})
      MATCH (c:Category {id: row.category_id})
      MERGE (a:Annotation {id: row.id})
      SET a += row
      MERGE (a)-[:BELONGS_TO_IMAGE]->(i)
      MERGE (a)-[:HAS_CATEGORY]->(c)
    `, seededImages.flatMap(buildAnnotationRows), { batchSize: BATCH_SIZE, label: 'anotacoes' });

    // Dimensao vem do proprio embedding (numero calculado aqui, nao entrada externa).
    const dimensions = imageRows[0]?.embedding.length ?? 0;
    if (dimensions > 0) {
      await neo4jService.executeWrite(session, `
        CREATE VECTOR INDEX image_embedding IF NOT EXISTS
        FOR (i:Image) ON (i.embedding)
        OPTIONS { indexConfig: { \`vector.dimensions\`: ${Math.trunc(dimensions)}, \`vector.similarity_function\`: 'cosine' } }
      `);
      await neo4jService.executeWrite(session, 'CALL db.awaitIndexes(120)');
    }

    const counts = await neo4jService.executeRead(session, `
      CALL () { MATCH (i:Image) RETURN count(i) AS images }
      CALL () { MATCH (a:Annotation) RETURN count(a) AS annotations }
      CALL () { MATCH (p:Patient) RETURN count(p) AS patients }
      RETURN images, annotations, patients
    `);
    console.log('[seed] Finalizado. Dimensao do embedding:', dimensions);
    console.log('[seed] Contagens:', counts.records[0]?.toObject());
  } finally {
    await session.close();
    await neo4jService.close();
  }
};

main().catch((error: unknown) => {
  console.error('[seed] Falha ao executar seed no Neo4j.');
  console.error(error);
  process.exit(1);
});
