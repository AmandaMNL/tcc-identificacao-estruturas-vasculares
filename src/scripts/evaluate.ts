import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import config from '../config.ts';
import { getHeldOutPatients, loadDataset, type DatasetImage } from '../services/dataset.ts';
import {
  box2dToBounds,
  cocoBboxToBounds,
  ellipseFromBounds,
  sanitizeBox2d,
  VESSEL_CATEGORY_IDS,
  type Box2d,
} from '../services/geometry.ts';
import {
  evaluateDetections,
  maskOverlap,
  summarizeCounts,
  sumCounts,
  type DetectionCounts,
  type GtVessel,
  type PredVessel,
} from '../evaluation/metrics.ts';

// Avalia o pipeline no(s) paciente(s) de holdout (nunca vistos pelo RAG) contra o gabarito COCO.
//
//   npm run evaluate                          # LLM real em todas as imagens do holdout
//   npm run evaluate -- --limit 2             # so as 2 primeiras (teste rapido/barato)
//   npm run evaluate -- --mode oracle         # usa o gabarito como predicao (valida metricas,
//                                             # mede o teto da aproximacao caixa -> elipse)
//   npm run evaluate -- --label "tiles-2x1"   # rotulo livre no relatorio, para comparar execucoes
//
// Saida: reports/eval-<data>-<rotulo>/{report.json, report.md, <imagem>.jpg}

const { values: args } = parseArgs({
  options: {
    mode: { type: 'string', default: 'llm' },
    patients: { type: 'string' },
    limit: { type: 'string' },
    iou: { type: 'string', default: '0.5' },
    label: { type: 'string', default: '' },
  },
});

const IOU_THRESHOLDS = [...new Set([Number(args.iou), 0.3, 0.5])].sort();
const CONFIDENCE_THRESHOLDS = [0, 0.3, 0.5, 0.7];

type PredictionResult = { vessels: PredVessel[]; summary: string; error?: string; ms: number };

const groundTruth = (image: DatasetImage): GtVessel[] => image.annotations.flatMap((annotation) => {
  const label = VESSEL_CATEGORY_IDS[annotation.categoryId];
  return label ? [{ label, bounds: cocoBboxToBounds(annotation.bbox), polygon: annotation.polygon }] : [];
});

const toPredVessels = (raw: unknown, width: number, height: number): PredVessel[] => {
  const list = (raw as { vascular_structures?: Array<{ label: string; confidence: number; box_2d: Box2d }> })
    .vascular_structures ?? [];
  return list.flatMap((vessel) => {
    const label = Object.values(VESSEL_CATEGORY_IDS).find((value) => value === vessel.label);
    const box = sanitizeBox2d(vessel.box_2d);
    if (!label || !box) return [];
    const bounds = box2dToBounds(box, width, height);
    return [{ label, bounds, confidence: vessel.confidence, polygon: ellipseFromBounds(bounds) }];
  });
};

const createLlmPredictor = async (outputDir: string) => {
  const { buildGraph } = await import('../graph/graph.ts');
  const { OpenRouterService } = await import('../services/openrouter.service.ts');
  const { RagService } = await import('../services/rag.service.ts');
  const { ImageAnnotatorService } = await import('../services/image.annotator.ts');

  const annotator = new ImageAnnotatorService();
  const ragService = new RagService();
  let currentName = 'image';
  const graph = buildGraph({
    llmClient: new OpenRouterService(),
    ragService,
    imageAnnotatorService: {
      annotateFromCoordinates: annotator.annotateFromCoordinates.bind(annotator),
      // Imagens anotadas da avaliacao vao para a pasta do relatorio, nao para response/.
      saveBase64Image: (base64: string) => {
        const filePath = path.join(outputDir, `${currentName}.jpg`);
        writeFileSync(filePath, Buffer.from(base64, 'base64'));
        return filePath;
      },
    },
    sendImageToLlm: true,
    receivedImage: false,
  });

  return {
    close: () => ragService.close(),
    predict: async (image: DatasetImage): Promise<PredictionResult> => {
      currentName = image.id.replaceAll('/', '_').replace(/\.png$/i, '');
      const started = Date.now();
      const result = await graph.invoke({ imageBase64: readFileSync(image.rawPath).toString('base64') });
      const parsed = JSON.parse(result.llmResponse) as { summary?: string; error?: string };
      return {
        vessels: result.responseError ? [] : toPredVessels(parsed, image.width, image.height),
        summary: parsed.summary ?? '',
        error: result.responseError || undefined,
        ms: Date.now() - started,
      };
    },
  };
};

const createOfflinePredictor = (mode: string) => ({
  close: async () => {},
  predict: async (image: DatasetImage): Promise<PredictionResult> => ({
    vessels: mode === 'oracle'
      ? groundTruth(image).map((gt) => ({ label: gt.label, bounds: gt.bounds, confidence: 1, polygon: ellipseFromBounds(gt.bounds) }))
      : [],
    summary: mode,
    ms: 0,
  }),
});

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

const main = async () => {
  const mode = args.mode ?? 'llm';
  if (!['llm', 'oracle', 'empty'].includes(mode)) throw new Error(`--mode invalido: ${mode}`);

  const patients = args.patients
    ? new Set(args.patients.split(',').map((value) => value.trim()))
    : getHeldOutPatients();
  const images = loadDataset().images
    .filter((image) => patients.has(image.patient))
    .slice(0, args.limit ? Number(args.limit) : undefined);

  if (images.length === 0) throw new Error(`Nenhuma imagem para os pacientes: ${[...patients].join(', ')}`);
  if (mode === 'llm' && [...patients].some((patient) => !getHeldOutPatients().has(patient))) {
    console.warn('[eval] ATENCAO: avaliando paciente que esta no RAG (vazamento de dados; metricas otimistas).');
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outputDir = path.resolve(process.cwd(), 'reports', `eval-${stamp}${args.label ? `-${args.label}` : ''}-${mode}`);
  mkdirSync(outputDir, { recursive: true });

  const predictor = mode === 'llm' ? await createLlmPredictor(outputDir) : createOfflinePredictor(mode);
  const perImage: Array<{
    image: string;
    prediction: PredictionResult;
    mask: Awaited<ReturnType<typeof maskOverlap>>;
    byIou: Record<string, DetectionCounts>;
  }> = [];

  try {
    for (const [index, image] of images.entries()) {
      const gt = groundTruth(image);
      const prediction = await predictor.predict(image);
      const mask = await maskOverlap(gt.map((g) => g.polygon), prediction.vessels.map((p) => p.polygon), image.width, image.height);
      const byIou = Object.fromEntries(IOU_THRESHOLDS.map((threshold) => [threshold, evaluateDetections(gt, prediction.vessels, threshold)]));

      perImage.push({ image: image.id, prediction, mask, byIou });
      const current = summarizeCounts(byIou[Number(args.iou)]);
      console.log(`[eval] ${index + 1}/${images.length} ${image.id}: gt=${gt.length} pred=${prediction.vessels.length} `
        + `P=${pct(current.precision)} R=${pct(current.recall)} Dice=${pct(mask.dice)}${prediction.error ? ` ERRO=${prediction.error}` : ''}`);
    }
  } finally {
    await predictor.close();
  }

  const maskTotals = perImage.reduce((acc, item) => ({
    intersection: acc.intersection + item.mask.intersection,
    gtArea: acc.gtArea + item.mask.gtArea,
    predArea: acc.predArea + item.mask.predArea,
  }), { intersection: 0, gtArea: 0, predArea: 0 });

  const aggregate = {
    by_iou: Object.fromEntries(IOU_THRESHOLDS.map((threshold) => {
      const counts = sumCounts(perImage.map((item) => item.byIou[threshold]));
      return [threshold, { ...summarizeCounts(counts), counts }];
    })),
    // Varredura de limiar de confianca (recalculada offline, sem novas chamadas ao LLM).
    by_confidence: Object.fromEntries(CONFIDENCE_THRESHOLDS.map((minConfidence) => {
      const counts = sumCounts(images.map((image, index) => evaluateDetections(
        groundTruth(image),
        perImage[index].prediction.vessels.filter((vessel) => vessel.confidence >= minConfidence),
        Number(args.iou),
      )));
      return [minConfidence, summarizeCounts(counts)];
    })),
    mask: {
      dice: (2 * maskTotals.intersection) / Math.max(1, maskTotals.gtArea + maskTotals.predArea),
      iou: maskTotals.intersection / Math.max(1, maskTotals.gtArea + maskTotals.predArea - maskTotals.intersection),
      mean_dice_per_image: perImage.reduce((sum, item) => sum + item.mask.dice, 0) / perImage.length,
    },
    count_mae: perImage.reduce((sum, item) => sum + Math.abs(item.prediction.vessels.length - item.byIou[Number(args.iou)].gt), 0) / perImage.length,
    errors: perImage.filter((item) => item.prediction.error).length,
    mean_latency_ms: perImage.reduce((sum, item) => sum + item.prediction.ms, 0) / perImage.length,
  };

  const report = {
    created_at: new Date().toISOString(),
    mode,
    label: args.label,
    patients: [...patients],
    images: images.length,
    config: {
      model: config.models[0],
      temperature: config.temperature,
      rag_examples: config.topK,
      gallery_per_class: config.ragGalleryPerClass,
      example_max_side: config.exampleImageMaxSide,
      tiles: `${config.tileColumns}x${config.tileRows}`,
      tile_overlap: config.tileOverlap,
      iou_threshold: Number(args.iou),
    },
    aggregate,
    per_image: perImage.map((item) => ({
      image: item.image,
      error: item.prediction.error,
      summary: item.prediction.summary,
      latency_ms: item.prediction.ms,
      dice: item.mask.dice,
      ...Object.fromEntries(Object.entries(item.byIou).map(([threshold, counts]) => [`iou_${threshold}`, {
        gt: counts.gt, pred: counts.pred, tp: counts.tp, fp: counts.fp, fn: counts.fn, class_aware_tp: counts.classAwareTp,
      }])),
    })),
  };

  writeFileSync(path.join(outputDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

  const headline = aggregate.by_iou[Number(args.iou)];
  const md = [
    `# Avaliacao (${mode}${args.label ? ` - ${args.label}` : ''})`,
    '',
    `Pacientes: ${report.patients.join(', ')} | imagens: ${images.length} | modelo: ${report.config.model} | tiles: ${report.config.tiles} | exemplos RAG: ${report.config.rag_examples}`,
    '',
    '| Metrica | Valor |',
    '|---|---|',
    `| Precisao (IoU>=${args.iou}) | ${pct(headline.precision)} |`,
    `| Recall (IoU>=${args.iou}) | ${pct(headline.recall)} |`,
    `| F1 deteccao | ${pct(headline.f1)} |`,
    `| F1 com classe correta | ${pct(headline.class_aware_f1)} |`,
    `| Acuracia de classe (pares casados) | ${pct(headline.class_accuracy_on_matched)} |`,
    `| IoU medio dos pares | ${pct(headline.mean_matched_iou)} |`,
    `| Dice de mascara (global) | ${pct(aggregate.mask.dice)} |`,
    `| Erro medio de contagem | ${aggregate.count_mae.toFixed(1)} vasos/imagem |`,
    `| Falhas do LLM | ${aggregate.errors} |`,
    '',
    '## Matriz de confusao (linhas = gabarito)',
    '',
    '| gabarito \\ predicao | nao dilatado | intermediario | muito dilatado | nao detectado |',
    '|---|---|---|---|---|',
    ...Object.values(VESSEL_CATEGORY_IDS).map((label) => {
      const row = headline.counts.confusion[label];
      return `| ${label} | ${row['not dilated vessel']} | ${row['Intermediately dilated vessel']} | ${row['highly dilated vessel']} | ${row.missed} |`;
    }),
    `| falso positivo | ${Object.values(headline.counts.confusion.false_positive).join(' | ')} | - |`,
    '',
    '## Varredura de confianca minima',
    '',
    '| conf >= | precisao | recall | F1 |',
    '|---|---|---|---|',
    ...Object.entries(aggregate.by_confidence).map(([threshold, metrics]) => `| ${threshold} | ${pct(metrics.precision)} | ${pct(metrics.recall)} | ${pct(metrics.f1)} |`),
    '',
  ].join('\n');

  writeFileSync(path.join(outputDir, 'report.md'), md);
  console.log(`\n${md}`);
  console.log(`[eval] Relatorio: ${outputDir}`);
};

main().catch((error: unknown) => {
  console.error('[eval] Falha:', error);
  process.exit(1);
});
