import type { CategoryStats, EncodedImage, RagContextResult } from '../services/rag.service.ts';

// Prompt da analise de vasos. Estrutura:
//  - system: tarefa, como as imagens se parecem, definicao das classes, armadilhas, formato.
//  - user (multimodal): galeria de vasos por classe -> exemplos (imagem + resposta correta
//    no MESMO formato da saida) -> imagem a analisar -> lembrete final do formato.
// Coordenadas: box_2d = [ymin, xmin, ymax, xmax] normalizado 0-1000 (formato nativo do Gemini).

export type PromptPart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: EncodedImage };

const formatStats = (stats: CategoryStats[]) => stats
  .filter((category) => category.id !== 4)
  .map((category) => `- ${category.name}: diametro equivalente ~${category.diameterUm.p10}-${category.diameterUm.p90} um `
    + `(mediana ${category.diameterUm.p50} um); razao de aspecto mediana ${category.aspectRatio.p50}; `
    + `${category.annotationCount} anotacoes no dataset.`)
  .join('\n');

export const getSystemPrompt = (stats: CategoryStats[] = []) => `
Voce e um analista de histopatologia especializado em linfonodos de drenagem tumoral (carcinoma ductal in situ de mama).
Sua tarefa e DETECTAR e CLASSIFICAR vasos sanguineos do tipo HEV (high endothelial venules) em imagens de imunofluorescencia,
seguindo o mesmo criterio de anotacao do dataset HEV-finder (Bekkhus et al., 2022).

# Como as imagens se parecem
- Fundo preto. Resolucao de ~0,5 um/pixel; uma imagem tipica tem 1934 x ~917 px.
- Os vasos aparecem como estruturas fechadas, ovais ou alongadas, formadas por um anel/rede de celulas com sinal VERDE,
  geralmente com sinal VERMELHO/LARANJA no interior ou na parede.
- Sinal AZUL difuso e pontilhado marca a regiao CCL21+ (zona de celulas T); ele NAO e um vaso.
- Redes verdes difusas e irregulares, sem forma oval fechada (comuns nas bordas da imagem, como capsula/estroma),
  NAO sao vasos anotados. Pontos vermelhos isolados tambem nao sao vasos.

# Classes (use exatamente estes rotulos)
- "not dilated vessel": vaso pequeno e compacto, parede espessa, celulas bem juntas, sem luz (lumen) visivel.
- "Intermediately dilated vessel": vaso maior, com luz parcialmente aberta e parede um pouco mais fina.
- "highly dilated vessel": vaso grande, frequentemente alongado ou ramificado, com luz ampla e parede fina/achatada.
A classe depende do grau de dilatacao (lumen), nao apenas do tamanho. Estatisticas reais do dataset:
${formatStats(stats) || '- (estatisticas indisponiveis)'}
Proporcao no dataset: ~54% nao dilatados, ~36% intermediarios, ~9% muito dilatados. Na duvida entre duas classes,
prefira a menos dilatada.

# Regras de deteccao
- Marque CADA vaso individualmente; uma imagem costuma ter de 10 a 40 vasos. Nao agrupe vasos vizinhos em uma caixa.
- A caixa deve envolver justo o contorno externo do vaso (anel verde inteiro), sem margem extra.
- Vasos cortados pela borda da imagem tambem contam.
- confidence (0 a 1) deve refletir a certeza de que e um vaso; use valores baixos para casos duvidosos em vez de omiti-los.

# Formato da resposta
Somente JSON valido, sem markdown e sem texto fora do JSON. Textos em portugues (UTF-8).
box_2d = [ymin, xmin, ymax, xmax], inteiros normalizados de 0 a 1000 em relacao a imagem analisada
(0 = topo/esquerda, 1000 = base/direita), independentemente da proporcao da imagem.
`.trim();

type UserPromptOptions = {
  sendImageToLlm: boolean;
  receivedImage: boolean;
  imageWidth: number;
  imageHeight: number;
  /** Quando a imagem enviada e um recorte da imagem original (inferencia em tiles). */
  tileDescription?: string;
};

const responseFormat = (width: number, height: number) => `{"summary":"<resumo em portugues dos achados>",`
  + `"has_vascular_structures":true,"image_width":${width},"image_height":${height},`
  + `"vascular_structures":[{"id":1,"label":"not dilated vessel","confidence":0.9,"box_2d":[ymin,xmin,ymax,xmax]}]}`;

const exampleSummary = (vessels: RagContextResult['examples'][number]['vessels']) => {
  const count = (label: string) => vessels.filter((vessel) => vessel.label === label).length;
  return `${vessels.length} vasos: ${count('not dilated vessel')} nao dilatados, `
    + `${count('Intermediately dilated vessel')} intermediarios, ${count('highly dilated vessel')} muito dilatados.`;
};

/** Partes multimodais (galeria + exemplos few-shot) montadas a partir do contexto do RAG. */
export const buildReferenceParts = (rag: RagContextResult): PromptPart[] => {
  const parts: PromptPart[] = [];

  if (rag.gallery.length > 0) {
    parts.push({ type: 'text', text: '## Galeria: vasos tipicos de cada classe (recortes ampliados de imagens anotadas)' });
    for (const crop of rag.gallery) {
      parts.push({ type: 'text', text: `Classe "${crop.label}" (diametro ~${crop.diameterUm} um):` });
      parts.push({ type: 'image', image: crop.image });
    }
  }

  if (rag.examples.length > 0) {
    // Sem isso o modelo copiava `confidence: 1` dos gabaritos e a confianca perdia o sentido.
    parts.push({
      type: 'text',
      text: 'Os gabaritos dos exemplos abaixo nao trazem confidence porque foram anotados por especialistas. '
        + 'Na SUA resposta, inclua confidence para cada vaso, refletindo sua certeza real (use valores menores para casos duvidosos).',
    });
  }

  rag.examples.forEach((example, index) => {
    parts.push({
      type: 'text',
      text: `## Exemplo ${index + 1} (imagem de referencia ja anotada por especialistas; NAO e a imagem a analisar)`,
    });
    parts.push({ type: 'image', image: example.image });
    parts.push({
      type: 'text',
      text: `Resposta correta para o exemplo ${index + 1}: ${JSON.stringify({
        summary: exampleSummary(example.vessels),
        has_vascular_structures: example.vessels.length > 0,
        image_width: example.width,
        image_height: example.height,
        vascular_structures: example.vessels,
      })}`,
    });
  });

  return parts;
};

export const getUserPromptTemplate = (ragSummary: string, options: UserPromptOptions) => {
  const size = `${options.imageWidth} x ${options.imageHeight} px`;

  if (options.receivedImage) {
    return [
      `Identifique as estruturas vasculares na imagem a analisar (${size}) usando como apoio os exemplos de referencia.`,
      'Gere a imagem anotada diretamente e devolva-a em base64 (sem prefixo data URL) no campo annotated_image_base64,',
      'com a mesma area, escala e posicao da imagem original.',
      `Responda SOMENTE com: {"summary":"...","has_vascular_structures":true,"image_width":${options.imageWidth},`
        + `"image_height":${options.imageHeight},"annotated_image_base64":"..."}`,
    ].join('\n');
  }

  const lines = [
    '# Tarefa',
    options.sendImageToLlm
      ? `Detecte e classifique todos os vasos da IMAGEM A ANALISAR (${size}), que vem depois dos exemplos.`
      : `Sem acesso a imagem, estime os vasos com base apenas no contexto recuperado (${size}).`,
    'Use a galeria e os exemplos apenas para calibrar aparencia e classe; as coordenadas devem se referir somente a imagem a analisar.',
  ];

  if (options.tileDescription) {
    lines.push(options.tileDescription);
  }

  lines.push(
    `Formato obrigatorio: ${responseFormat(options.imageWidth, options.imageHeight)}`,
    'Se nao houver vasos, retorne vascular_structures vazio e has_vascular_structures=false.',
  );

  if (!options.sendImageToLlm) {
    lines.push(`Contexto recuperado: ${ragSummary}`);
  }

  return lines.join('\n');
};

export const getQueryImageIntro = (width: number, height: number) => (
  `## IMAGEM A ANALISAR (${width} x ${height} px). Responda apenas sobre esta imagem, no formato JSON pedido.`
);
