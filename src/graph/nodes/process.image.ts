import type { GraphState } from '../graph.ts';
import { normalizeImageBase64 } from '../../services/image.signature.ts';
import { computeImageEmbedding } from '../../services/vision.features.ts';

export function processImage() {
  return async (state: GraphState): Promise<Partial<GraphState>> => {
    const normalizedImage = await normalizeImageBase64(state.imageBase64?.trim() ?? '');

    if (!normalizedImage.base64) {
      throw new Error('Nao foi possivel obter imageBase64 para processamento.');
    }

    return {
      imageBase64: normalizedImage.base64,
      imageMimeType: normalizedImage.mimeType,
      imageWidth: normalizedImage.width,
      imageHeight: normalizedImage.height,
      // Mesmo embedding usado no seed: e a chave da busca vetorial no Neo4j.
      imageEmbedding: await computeImageEmbedding(Buffer.from(normalizedImage.base64, 'base64')),
      content: '',
    };
  };
}
