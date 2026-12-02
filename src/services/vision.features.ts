import sharp from 'sharp';

// Embedding visual leve (sem modelo de deep learning) pensado para imunofluorescencia:
// fundo preto, vasos com sinal verde/vermelho e regiao CCL21+ em azul.
// Combina histogramas por canal, textura (gradiente), co-localizacao de canais e
// densidade espacial ordenada (invariante a posicao). Substitui a antiga "assinatura"
// de 8 faixas horizontais de brilho, que nao distinguia morfologia.

export const EMBEDDING_VERSION = 'if-color-texture-v1';

const SIZE = 256;
const HIST_BINS = 16;
const GRAD_BINS = 8;
const GRID = 4;

const l2Normalize = (values: number[]): number[] => {
  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
  return norm > 0 ? values.map((value) => value / norm) : values.map(() => 0);
};

/** Cada bloco e normalizado e ponderado para que nenhum domine a distancia. */
const weightedBlock = (values: number[], weight: number) => l2Normalize(values).map((value) => value * weight);

export const computeImageEmbedding = async (buffer: Buffer): Promise<number[]> => {
  const { data } = await sharp(buffer, { failOn: 'none' })
    .rotate()
    .removeAlpha()
    .toColorspace('srgb')
    .resize(SIZE, SIZE, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixelCount = SIZE * SIZE;
  const hist = Array.from({ length: 3 }, () => new Array<number>(HIST_BINS).fill(0));
  const gradHist = Array.from({ length: 3 }, () => new Array<number>(GRAD_BINS).fill(0));
  const sums = [0, 0, 0];
  const sumsSq = [0, 0, 0];
  const above = Array.from({ length: 3 }, () => [0, 0, 0]);
  const thresholds = [32, 64, 128];
  const cells = Array.from({ length: 3 }, () => new Array<number>(GRID * GRID).fill(0));
  let redGreen = 0;
  let greenNotBlue = 0;
  let blueOnly = 0;

  const at = (x: number, y: number, channel: number) => data[(y * SIZE + x) * 3 + channel];

  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const cell = Math.floor((y * GRID) / SIZE) * GRID + Math.floor((x * GRID) / SIZE);
      const r = at(x, y, 0);
      const g = at(x, y, 1);
      const b = at(x, y, 2);

      for (let channel = 0; channel < 3; channel += 1) {
        const value = channel === 0 ? r : channel === 1 ? g : b;
        // Escala raiz: a fluorescencia concentra quase tudo em valores baixos.
        hist[channel][Math.min(HIST_BINS - 1, Math.floor(Math.sqrt(value / 255) * HIST_BINS))] += 1;
        sums[channel] += value;
        sumsSq[channel] += value * value;
        thresholds.forEach((threshold, index) => {
          if (value > threshold) above[channel][index] += 1;
        });
        cells[channel][cell] += value;

        if (x + 1 < SIZE && y + 1 < SIZE) {
          const gx = at(x + 1, y, channel) - value;
          const gy = at(x, y + 1, channel) - value;
          const magnitude = Math.sqrt(gx * gx + gy * gy) / 361; // max ~ 255*sqrt(2)
          gradHist[channel][Math.min(GRAD_BINS - 1, Math.floor(Math.sqrt(magnitude) * GRAD_BINS))] += 1;
        }
      }

      if (r > 48 && g > 48) redGreen += 1;
      if (g > 48 && b < 48) greenNotBlue += 1;
      if (b > 48 && g < 48 && r < 48) blueOnly += 1;
    }
  }

  const stats: number[] = [];
  for (let channel = 0; channel < 3; channel += 1) {
    const mean = sums[channel] / pixelCount;
    const variance = Math.max(0, sumsSq[channel] / pixelCount - mean * mean);
    stats.push(mean / 255, Math.sqrt(variance) / 255);
  }

  const cellPixels = pixelCount / (GRID * GRID);
  // Medias por celula ordenadas: descreve quao espalhado esta o sinal, sem depender de onde.
  const sortedCells = cells.flatMap((channelCells) => channelCells
    .map((value) => value / cellPixels / 255)
    .sort((a, b) => a - b));

  return l2Normalize([
    ...weightedBlock(hist.flat().map((count) => Math.sqrt(count / pixelCount)), 1.0),
    ...weightedBlock(gradHist.flat().map((count) => Math.sqrt(count / pixelCount)), 0.8),
    ...weightedBlock(stats, 0.6),
    ...weightedBlock(above.flat().map((count) => Math.sqrt(count / pixelCount)), 0.8),
    ...weightedBlock([redGreen, greenNotBlue, blueOnly].map((count) => Math.sqrt(count / pixelCount)), 0.8),
    ...weightedBlock(sortedCells, 0.6),
  ]);
};

export const cosineSimilarity = (a: number[], b: number[]): number => {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0;
};
