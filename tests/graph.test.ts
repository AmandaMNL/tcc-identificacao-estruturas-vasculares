import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGraph } from '../src/graph/graph.ts';
import type { StructuredLlmService } from '../src/services/openrouter.service.ts';
import type { RagContextResult, RagRetriever } from '../src/services/rag.service.ts';
import type { ImageAnnotatorService } from '../src/services/image.annotator.ts';
import type { PromptPart } from '../src/prompts/image.analiser.ts';

const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9sotkWAAAAAASUVORK5CYII=';
const TINY_JPEG = { base64: VALID_PNG_BASE64, mimeType: 'image/png' };

const ragContext: RagContextResult = {
  examples: [{
    imageId: 'DCIS/Patient_002/10.png',
    patient: 'Patient_002',
    similarity: 0.98,
    width: 1934,
    height: 917,
    image: TINY_JPEG,
    vessels: [{ id: 1, label: 'not dilated vessel', box_2d: [100, 100, 200, 150] }],
  }],
  gallery: [{ label: 'highly dilated vessel', imageId: 'DCIS/Patient_002/10.png', diameterUm: 52, image: TINY_JPEG }],
  categoryStats: [{ id: 1, name: 'not dilated vessel', annotationCount: 10, diameterUm: { p10: 19, p50: 28, p90: 45 }, aspectRatio: { p50: 1.2, p90: 2 } }],
  promptContext: JSON.stringify({ examples: [{ image: 'DCIS/Patient_002/10.png' }] }),
};

const mockRagService: RagRetriever = { getImageContext: async () => ragContext };

const llmData = {
  summary: 'Resumo objetivo dos achados vasculares.',
  has_vascular_structures: true,
  image_width: 1,
  image_height: 1,
  vascular_structures: [
    { id: 1, label: 'not dilated vessel', confidence: 0.92, box_2d: [100, 100, 300, 300] },
    // Duplicata (mesmo vaso) deve ser removida; rotulo em caixa diferente deve ser normalizado.
    { id: 2, label: 'NOT DILATED VESSEL', confidence: 0.5, box_2d: [110, 100, 300, 300] },
    // Rotulo invalido e caixa invalida devem ser descartados.
    { id: 3, label: 'CCL21+', confidence: 0.9, box_2d: [0, 0, 10, 10] },
    { id: 4, label: 'highly dilated vessel', confidence: 0.9, box_2d: [500, 500, 500, 500] },
  ],
};

const recordedParts: PromptPart[][] = [];

const mockLlmService: StructuredLlmService = {
  generateStructured: async () => ({ success: true, data: llmData }),
  generateStructuredFromImage: async (_system: string, parts: PromptPart[]) => {
    recordedParts.push(parts);
    return { success: true, data: llmData };
  },
};

const failingLlmService: StructuredLlmService = {
  generateStructured: async () => ({ success: false, error: 'forced llm error' }),
  generateStructuredFromImage: async () => ({ success: false, error: 'forced llm image error' }),
};

const mockImageAnnotatorService: Pick<ImageAnnotatorService, 'annotateFromCoordinates' | 'saveBase64Image'> = {
  annotateFromCoordinates: async () => 'bG9jYWwtaW1hZ2UtYW5ub3RhdGlvbi1iYXNlNjQ=',
  saveBase64Image: () => 'src/response/test-output.jpg',
};

test('grafo envia exemplos few-shot + imagem e devolve vasos validados em box_2d', async () => {
  recordedParts.length = 0;
  const graph = buildGraph({
    llmClient: mockLlmService,
    ragService: mockRagService,
    imageAnnotatorService: mockImageAnnotatorService,
    sendImageToLlm: true,
    receivedImage: false,
  });

  const result = await graph.invoke({ imageBase64: VALID_PNG_BASE64 });

  assert.ok(result.imageEmbedding.length > 0, 'embedding calculado no processImage');
  assert.equal(result.responseImagePath, 'src/response/test-output.jpg');
  assert.equal(Boolean(result.responseJsonPath), true);

  const parsed = JSON.parse(result.llmResponse);
  assert.equal(parsed.vascular_structures.length, 1);
  assert.equal(parsed.vascular_structures[0].label, 'not dilated vessel');
  assert.deepEqual(parsed.vascular_structures[0].box_2d, [100, 100, 300, 300]);
  assert.ok(Array.isArray(parsed.vascular_structures[0].bbox_px));
  assert.ok(parsed.annotated_image_base64.length > 0);

  // Ordem das partes: instrucoes -> galeria -> exemplo + resposta correta -> imagem consultada (ultima).
  const parts = recordedParts[0];
  assert.equal(parts[0].type, 'text');
  assert.equal(parts.at(-1)?.type, 'image');
  const texts = parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(texts, /Resposta correta para o exemplo 1/);
  assert.match(texts, /"box_2d":\[100,100,200,150\]/);
  // Gabaritos nao levam confidence (o modelo copiava o valor 1 dos exemplos).
  assert.doesNotMatch(texts, /Resposta correta[^\n]*"confidence"/);
  assert.match(texts, /IMAGEM A ANALISAR/);
});

test('grafo pula overlay e saveResult quando o LLM falha', async () => {
  const graph = buildGraph({
    llmClient: failingLlmService,
    ragService: mockRagService,
    imageAnnotatorService: mockImageAnnotatorService,
    sendImageToLlm: true,
    receivedImage: false,
  });

  const result = await graph.invoke({ imageBase64: VALID_PNG_BASE64 });

  assert.equal(result.responseError, 'forced llm image error');
  assert.equal(Boolean(result.responseImagePath), false);
  assert.equal(JSON.parse(result.llmResponse).error, 'forced llm image error');
});
