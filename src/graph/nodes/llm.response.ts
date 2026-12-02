import sharp from 'sharp';
import { z } from 'zod';
import {
  buildReferenceParts,
  getQueryImageIntro,
  getSystemPrompt,
  getUserPromptTemplate,
  type PromptPart,
} from '../../prompts/image.analiser.ts';
import type { StructuredLlmService } from '../../services/openrouter.service.ts';
import type { RagContextResult, RagRetriever } from '../../services/rag.service.ts';
import {
  box2dToBounds,
  boundsIoU,
  boundsToBox2d,
  canonicalVesselLabel,
  sanitizeBox2d,
  type Bounds,
  type Box2d,
  type VesselLabel,
} from '../../services/geometry.ts';
import type { GraphState } from '../graph.ts';
import config from '../../config.ts';

const pointSchema = z.object({ x: z.number(), y: z.number() });

const vascularStructureSchema = z.object({
  id: z.union([z.string(), z.number()]).nullable().optional(),
  label: z.string().min(1),
  confidence: z.number().default(0.5),
  box_2d: z.array(z.number()).length(4),
  contour_points: z.array(pointSchema).optional(),
});

const summarySchema = z.object({
  summary: z.string().min(1),
  has_vascular_structures: z.boolean(),
  image_width: z.number().int().positive(),
  image_height: z.number().int().positive(),
});

export const coordinatesResponseSchema = summarySchema.extend({
  vascular_structures: z.array(vascularStructureSchema),
  tumor_boundaries: z.array(pointSchema).default([]),
});

const annotatedImageResponseSchema = summarySchema.extend({
  annotated_image_base64: z.string().min(1),
});

export type DetectedVessel = {
  id: number;
  label: VesselLabel;
  confidence: number;
  box_2d: Box2d;
};

type LlmResponseDependencies = {
  llmClient: StructuredLlmService;
  ragService: RagRetriever;
  sendImageToLlm: boolean;
  receivedImage: boolean;
};

type Tile = { left: number; top: number; width: number; height: number; column: number; row: number };

/** Divide a imagem em colunas x linhas com sobreposicao. */
export const computeTiles = (width: number, height: number, columns: number, rows: number, overlap: number): Tile[] => {
  const cols = Math.max(1, Math.trunc(columns));
  const rws = Math.max(1, Math.trunc(rows));
  const tileWidth = cols === 1 ? width : Math.min(width, Math.ceil((width / cols) * (1 + overlap)));
  const tileHeight = rws === 1 ? height : Math.min(height, Math.ceil((height / rws) * (1 + overlap)));
  const tiles: Tile[] = [];

  for (let row = 0; row < rws; row += 1) {
    for (let column = 0; column < cols; column += 1) {
      const left = cols === 1 ? 0 : Math.round((column * (width - tileWidth)) / (cols - 1));
      const top = rws === 1 ? 0 : Math.round((row * (height - tileHeight)) / (rws - 1));
      tiles.push({ left, top, width: tileWidth, height: tileHeight, column, row });
    }
  }
  return tiles;
};

/** Valida rotulo/caixa devolvidos pelo modelo e converte do espaco do tile para o da imagem inteira. */
const toImageVessels = (
  raw: Array<z.infer<typeof vascularStructureSchema>>,
  tile: Tile,
  imageWidth: number,
  imageHeight: number,
): Array<Omit<DetectedVessel, 'id'> & { bounds: Bounds }> => raw.flatMap((structure) => {
  const label = canonicalVesselLabel(structure.label);
  const box = sanitizeBox2d(structure.box_2d);
  if (!label || !box) return [];

  const local = box2dToBounds(box, tile.width, tile.height);
  const bounds = {
    minX: local.minX + tile.left,
    minY: local.minY + tile.top,
    maxX: local.maxX + tile.left,
    maxY: local.maxY + tile.top,
  };
  return [{
    label,
    confidence: Math.max(0, Math.min(1, structure.confidence)),
    box_2d: boundsToBox2d(bounds, imageWidth, imageHeight),
    bounds,
  }];
});

const intersectionOverMin = (a: Bounds, b: Bounds) => {
  const ix = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX));
  const iy = Math.max(0, Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY));
  const minArea = Math.min((a.maxX - a.minX) * (a.maxY - a.minY), (b.maxX - b.minX) * (b.maxY - b.minY));
  return minArea > 0 ? (ix * iy) / minArea : 0;
};

/** Supressao de duplicatas (mesmo vaso visto em dois tiles ou repetido pelo modelo). */
export const mergeDetections = (
  detections: Array<Omit<DetectedVessel, 'id'> & { bounds: Bounds }>,
): DetectedVessel[] => {
  const kept: Array<Omit<DetectedVessel, 'id'> & { bounds: Bounds }> = [];
  for (const detection of [...detections].sort((a, b) => b.confidence - a.confidence)) {
    const duplicate = kept.some((other) => boundsIoU(other.bounds, detection.bounds) >= 0.5
      || intersectionOverMin(other.bounds, detection.bounds) >= 0.8);
    if (!duplicate) kept.push(detection);
  }
  return kept.map(({ bounds: _bounds, ...vessel }, index) => ({ id: index + 1, ...vessel }));
};

const buildSummary = (vessels: DetectedVessel[]) => {
  if (vessels.length === 0) return 'Nenhum vaso identificado na imagem.';
  const count = (label: VesselLabel) => vessels.filter((vessel) => vessel.label === label).length;
  return `Foram identificados ${vessels.length} vasos: ${count('not dilated vessel')} nao dilatados, `
    + `${count('Intermediately dilated vessel')} intermediariamente dilatados e `
    + `${count('highly dilated vessel')} muito dilatados.`;
};

const cropTile = async (imageBase64: string, tile: Tile, isWholeImage: boolean) => {
  if (isWholeImage) return { base64: imageBase64, mimeType: 'image/png' };
  const buffer = await sharp(Buffer.from(imageBase64, 'base64'))
    .extract({ left: tile.left, top: tile.top, width: tile.width, height: tile.height })
    .png()
    .toBuffer();
  return { base64: buffer.toString('base64'), mimeType: 'image/png' };
};

export function llmResponse(dependencies: LlmResponseDependencies) {
  return async (state: GraphState): Promise<Partial<GraphState>> => {
    try {
      const rag: RagContextResult = await dependencies.ragService.getImageContext(state.imageEmbedding, config.topK);
      const systemPrompt = getSystemPrompt(rag.categoryStats);
      const shouldSendImage = dependencies.sendImageToLlm || dependencies.receivedImage;

      // Modo legado: o modelo devolve a propria imagem anotada.
      if (dependencies.receivedImage) {
        const parts: PromptPart[] = [
          { type: 'text', text: getUserPromptTemplate(rag.promptContext, { ...dependencies, imageWidth: state.imageWidth, imageHeight: state.imageHeight }) },
          ...buildReferenceParts(rag),
          { type: 'text', text: getQueryImageIntro(state.imageWidth, state.imageHeight) },
          { type: 'image', image: { base64: state.imageBase64, mimeType: state.imageMimeType } },
        ];
        const result = await dependencies.llmClient.generateStructuredFromImage(systemPrompt, parts, annotatedImageResponseSchema);
        return result.success
          ? { content: rag.promptContext, responseError: '', llmResponse: JSON.stringify(result.data) }
          : { content: rag.promptContext, responseError: result.error ?? 'LLM response failed.', llmResponse: JSON.stringify({ error: result.error }) };
      }

      const tiles = shouldSendImage
        ? computeTiles(state.imageWidth, state.imageHeight, config.tileColumns, config.tileRows, config.tileOverlap)
        : [{ left: 0, top: 0, width: state.imageWidth, height: state.imageHeight, column: 0, row: 0 }];
      const isWholeImage = tiles.length === 1;
      const referenceParts = shouldSendImage ? buildReferenceParts(rag) : [];
      const detections: Parameters<typeof mergeDetections>[0] = [];
      const summaries: string[] = [];

      for (const tile of tiles) {
        const userPrompt = getUserPromptTemplate(rag.promptContext, {
          sendImageToLlm: dependencies.sendImageToLlm,
          receivedImage: false,
          imageWidth: tile.width,
          imageHeight: tile.height,
          tileDescription: isWholeImage
            ? undefined
            : `A imagem a analisar e o recorte (coluna ${tile.column + 1}, linha ${tile.row + 1}) de uma imagem maior. `
              + 'Marque tambem os vasos cortados pela borda do recorte; as caixas devem ser relativas ao recorte.',
        });

        const result = shouldSendImage
          ? await dependencies.llmClient.generateStructuredFromImage(systemPrompt, [
            { type: 'text', text: userPrompt },
            ...referenceParts,
            { type: 'text', text: getQueryImageIntro(tile.width, tile.height) },
            { type: 'image', image: await cropTile(state.imageBase64, tile, isWholeImage) },
          ], coordinatesResponseSchema)
          : await dependencies.llmClient.generateStructured(systemPrompt, userPrompt, coordinatesResponseSchema);

        if (!result.success) {
          return {
            content: rag.promptContext,
            responseError: result.error ?? 'LLM response failed.',
            llmResponse: JSON.stringify({ error: result.error ?? 'LLM response failed.' }),
          };
        }

        const data = coordinatesResponseSchema.parse(result.data);
        summaries.push(data.summary);
        detections.push(...toImageVessels(data.vascular_structures, tile, state.imageWidth, state.imageHeight));
      }

      const vessels = mergeDetections(detections);

      return {
        content: rag.promptContext,
        responseError: '',
        llmResponse: JSON.stringify({
          summary: isWholeImage ? summaries[0] : buildSummary(vessels),
          has_vascular_structures: vessels.length > 0,
          image_width: state.imageWidth,
          image_height: state.imageHeight,
          coordinate_space: 'normalized_1000',
          vascular_structures: vessels,
          rag: JSON.parse(rag.promptContext) as unknown,
        }),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { responseError: message, llmResponse: JSON.stringify({ error: message }) };
    }
  };
}
