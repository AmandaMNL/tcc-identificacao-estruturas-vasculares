const config = {
  openrouterKey: process.env.OPENROUTER_API_KEY,
  baseUrl: 'https://openrouter.ai/api/v1',
  httpReferer: process.env.OPENROUTER_HTTP_REFERER,
  xTitle: process.env.OPENROUTER_X_TITLE,
  // LLM_MODEL sobrescreve o modelo (ex.: comparar variantes do Gemini na avaliacao).
  models: [
    process.env.LLM_MODEL || 'google/gemini-3.1-flash-image', // para img
    // 'google/gemini-3.1-flash-image', // para img
    // 'openai/gpt-5.4-image-2', // para img
    // 'nex-agi/nex-n2-mini', // para txt
    // 'nvidia/nemotron-3-ultra-550b-a55b', // para txt
  ],
  // Baixa para respostas estaveis/deterministicas na deteccao.
  temperature: Number(process.env.LLM_TEMPERATURE ?? 0.1),
  maxTokens: Number(process.env.OPENROUTER_MAX_TOKENS ?? 32000),
  // Quantas imagens semelhantes (com gabarito) entram como exemplos few-shot.
  topK: Number(process.env.RAG_EXAMPLES ?? 2),
  // Recortes de vasos por classe enviados como "galeria" visual.
  ragGalleryPerClass: Number(process.env.RAG_GALLERY_PER_CLASS ?? 2),
  // Lado maior (px) das imagens de exemplo enviadas ao modelo.
  exampleImageMaxSide: Number(process.env.RAG_EXAMPLE_MAX_SIDE ?? 1280),
  // Inferencia em recortes: divide a imagem em colunas x linhas com sobreposicao
  // e junta as deteccoes (ajuda com vasos pequenos). 1x1 = imagem inteira.
  tileColumns: Number(process.env.LLM_TILE_COLUMNS ?? 1),
  tileRows: Number(process.env.LLM_TILE_ROWS ?? 1),
  tileOverlap: Number(process.env.LLM_TILE_OVERLAP ?? 0.12),
  defaultImagePath: '',
  // true: envia a imagem para o LLM (necessário para o modelo enxergar a lâmina)
  sendImageToLlm: (process.env.LLM_SEND_IMAGE ?? 'true') === 'true',
  // false: LLM devolve coordenadas e o código desenha o overlay (applyOverlay)
  // true: LLM gera a imagem anotada sozinho (sem overlay do código)
  receivedImage: (process.env.LLM_RECEIVED_IMAGE ?? 'false') === 'true',
  maxAttempts: 3,
  baseRetryDelayMs: 2000,
};

export default config;