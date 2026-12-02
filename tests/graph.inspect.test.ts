import test from 'node:test';
import { readFileSync } from 'node:fs';
import { buildGraph } from '../src/graph/graph.ts';
import { RagService } from '../src/services/rag.service.ts';
import { OpenRouterService } from '../src/services/openrouter.service.ts';
import { ImageAnnotatorService } from '../src/services/image.annotator.ts';

// Execucao real (Neo4j + OpenRouter) em uma imagem do paciente de holdout.
// Para metricas, use `npm run evaluate`.
test('pipeline real em uma imagem do holdout', async () => {
  const imageBase64 = readFileSync('data/imagesRaw/DCIS/Patient_001/10.png').toString('base64');
  const ragService = new RagService();

  try {
    const graph = buildGraph({
      llmClient: new OpenRouterService(),
      ragService,
      imageAnnotatorService: new ImageAnnotatorService(),
    });

    const result = await graph.invoke({ imageBase64 });
    const { annotated_image_base64: _image, ...parsed } = JSON.parse(result.llmResponse);
    console.log('Resposta:', JSON.stringify(parsed, null, 2));
  } finally {
    await ragService.close();
  }
});
