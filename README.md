# Fluxo completo do projeto

Este documento explica o funcionamento atual do fluxo de análise de imagens vasculares do projeto, do carregamento da imagem até a resposta final salva em disco. O objetivo é registrar de forma clara como a aplicação foi montada, o papel de cada configuração e as escolhas técnicas feitas para integrar TypeScript, Node.js, LangChain, OpenRouter, RAG e Neo4j.

## Visão geral

O fluxo principal segue esta ideia:

1. a imagem de entrada é carregada e normalizada;
2. um embedding visual da imagem é calculado (cor, textura e distribuição dos canais de fluorescência);
3. o RAG busca no índice vetorial do Neo4j as imagens anotadas mais semelhantes e monta exemplos few-shot e uma galeria de vasos por classe;
4. o prompt é montado com definição das classes, exemplos com a resposta correta e a imagem a analisar;
5. o modelo da OpenRouter gera a resposta;
6. dependendo das flags de configuração, a resposta pode vir como contorno estruturado ou como imagem anotada;
7. o resultado final é salvo em `response/` na raiz do projeto.

O projeto hoje trabalha com dois modos principais:

- modo contorno: a LLM devolve JSON com `vascular_structures` e o overlay é montado localmente;
- modo imagem: a LLM devolve `annotated_image_base64` e o sistema apenas salva a imagem produzida.

## O que cada configuração faz

As principais configurações ficam em [src/config.ts](src/config.ts).

Quase todas podem ser ajustadas pelo `.env`, sem mexer no código (veja `.env.exemplo`):

| Campo no `config.ts` | Variável no `.env` | Padrão | O que faz |
|---|---|---|---|
| `openrouterKey` | `OPENROUTER_API_KEY` | — | Chave da OpenRouter |
| `httpReferer`, `xTitle` | `OPENROUTER_HTTP_REFERER`, `OPENROUTER_X_TITLE` | — | Cabeçalhos de identificação da aplicação |
| `models[0]` | `LLM_MODEL` | `google/gemini-3.1-flash-image` | Modelo usado na análise |
| `temperature` | `LLM_TEMPERATURE` | `0.1` | Aleatoriedade; baixa para respostas estáveis |
| `maxTokens` | `OPENROUTER_MAX_TOKENS` | `32000` | Limite de tokens de saída |
| `topK` | `RAG_EXAMPLES` | `2` | Imagens semelhantes enviadas como exemplos |
| `ragGalleryPerClass` | `RAG_GALLERY_PER_CLASS` | `2` | Recortes de vasos por classe na galeria |
| `exampleImageMaxSide` | `RAG_EXAMPLE_MAX_SIDE` | `1280` | Lado maior (px) das imagens de exemplo |
| `tileColumns`, `tileRows` | `LLM_TILE_COLUMNS`, `LLM_TILE_ROWS` | `1`, `1` | Divisão da imagem em recortes |
| `tileOverlap` | `LLM_TILE_OVERLAP` | `0.12` | Sobreposição entre recortes |
| `sendImageToLlm` | `LLM_SEND_IMAGE` | `true` | Envia a imagem ao modelo |
| `receivedImage` | `LLM_RECEIVED_IMAGE` | `false` | `true`: o modelo devolve a imagem anotada; `false`: devolve caixas e o código desenha o overlay |
| — | `RAG_HOLDOUT_PATIENTS` | `Patient_001` | Pacientes fora do RAG (conjunto de teste) |
| `maxAttempts`, `baseRetryDelayMs` | — | `3`, `2000` | Tentativas e atraso entre retries |

## Como rodar

1. Copie `.env.exemplo` para `.env` e preencha `OPENROUTER_API_KEY`. O `.env` está no `.gitignore` e não deve ser commitado (o repositório é público).
2. `npm install`
3. `npm run neo4j:up` (precisa do Docker Desktop aberto) e `npm run neo4j:seed`
4. `npm run langgraph:serve` e abra https://smith.langchain.com/studio?baseUrl=http://localhost:2024
5. No grafo `tcc`, aba **Chat**, anexe uma imagem. Para um teste justo, use uma de `data/imagesRaw/DCIS/Patient_001/`, que fica fora do RAG.

Para conferir se a chave é aceita sem gastar crédito: `GET https://openrouter.ai/api/v1/key` com o cabeçalho `Authorization: Bearer <chave>`. Uma resposta 401 indica chave inválida ou expirada.

## Como funciona a integração com OpenRouter e LangChain

A integração com OpenRouter está concentrada em [src/services/openrouter.service.ts](src/services/openrouter.service.ts).

### Papel do LangChain

O projeto usa `@langchain/openai` e `@langchain/core` como camada de integração com o modelo. Em vez de chamar a API diretamente, o código cria um `ChatOpenAI` e envia mensagens no formato esperado pelo framework.

Isso traz algumas vantagens:

- padroniza o envio de mensagens de sistema e usuário;
- facilita o suporte a texto e imagem no mesmo fluxo;
- simplifica retries e manuseio de falhas;
- permite alternar entre geração estruturada e geração multimodal sem reescrever toda a integração.

### OpenRouter como gateway de modelos

A OpenRouter funciona como camada de roteamento entre o projeto e diferentes modelos hospedados por provedores distintos. O mesmo código pode usar modelos de texto ou imagem, dependendo da configuração em `models`.

Hoje o projeto usa dois caminhos principais:

- `generateStructured(...)`: usado quando a resposta é texto/JSON puro;
- `generateStructuredFromImage(...)`: usado quando a imagem precisa ser enviada junto com o prompt.

### Como a resposta é validada

O retorno do modelo não é aceito de forma cega. Depois de receber a resposta, o serviço:

1. remove caracteres de controle e sujeira de formatação;
2. remove cercas markdown como ```json quando existirem;
3. extrai o trecho JSON;
4. valida com Zod;
5. só então devolve o objeto estruturado ao grafo.

Isso foi necessário porque o modelo às vezes responde com cercas markdown, texto auxiliar ou formatos ligeiramente diferentes do esperado.

## Como o prompt JSON foi montado

O prompt é construído em [src/prompts/image.analiser.ts](src/prompts/image.analiser.ts).

### Estrutura geral

O prompt é dividido em três partes:

1. `getSystemPrompt()`: monta as regras gerais do comportamento do modelo;
2. `getUserPromptTemplate(...)`: monta a instrução específica da tarefa atual;
3. contexto RAG: entra no prompt como apoio sem substituir a evidência da imagem.

### Por que JSON

O projeto usa JSON porque a saída precisa ser consumida por etapas posteriores do pipeline:

- o overlay local precisa saber onde desenhar;
- o salvamento precisa manter uma estrutura previsível;
- os testes conseguem validar campos com facilidade;
- o fluxo fica menos dependente de texto livre e mais fácil de depurar.

### Quando a saída é contorno

No modo contorno, o modelo deve devolver um JSON com, no mínimo:

- `summary`
- `has_vascular_structures`
- `image_width`
- `image_height`
- `vascular_structures`
- `tumor_boundaries`

Cada estrutura vascular traz:

- `id`
- `label` (uma das classes do dataset: `not dilated vessel`, `Intermediately dilated vessel`, `highly dilated vessel`)
- `confidence`
- `box_2d`: `[ymin, xmin, ymax, xmax]` normalizado de 0 a 1000

O formato `box_2d` é o formato nativo de detecção do Gemini, que localiza objetos com mais precisão do que contornos livres. O overlay desenha a elipse inscrita em cada caixa, e o JSON salvo também traz `bbox_px` (`[x, y, w, h]` em pixels). As caixas devolvidas são validadas: rótulos são normalizados, caixas invertidas são corrigidas, caixas degeneradas e duplicadas são descartadas.

Com `LLM_TILE_COLUMNS`/`LLM_TILE_ROWS` a imagem pode ser dividida em recortes com sobreposição; cada recorte é analisado separadamente e as detecções são unidas por supressão de duplicatas. Isso ajuda com vasos pequenos, ao custo de mais chamadas.

### Quando a saída é imagem

No modo imagem, o prompt pede:

- `summary`
- `has_vascular_structures`
- `image_width`
- `image_height`
- `annotated_image_base64`

Nesse caso a intenção é que a própria LLM devolva a imagem já anotada, reduzindo a necessidade de montagem local do overlay.

### Papel das flags no prompt

- `sendImageToLlm = false`: o modelo recebe apenas o contexto textual do RAG e devolve contornos em JSON.
- `sendImageToLlm = true`: o modelo recebe a imagem de entrada e pode usá-la para gerar a resposta.
- `receviedImage = true`: o modelo deve devolver imagem anotada.
- `receviedImage = false`: o modelo deve devolver contornos estruturados.

## O que é RAG e como foi feito

RAG significa Retrieval-Augmented Generation. Na prática, é o processo de recuperar contexto relevante antes de perguntar ao modelo.

Neste projeto, o RAG ajuda a LLM de duas formas:

- traz o contexto do caso mais semelhante;
- entrega metadados e artefatos auxiliares do paciente semelhante.

### Por que o RAG foi usado

O problema não é apenas “descrever uma imagem”; é identificar estruturas vasculares dentro de um domínio específico, com anotações e classes pré-existentes. O RAG reduz a chance de o modelo trabalhar só no vazio, porque ele recebe:

- **exemplos few-shot** (`RAG_EXAMPLES`, padrão 2): as imagens anotadas mais semelhantes, cada uma seguida da **resposta correta no mesmo formato JSON** que o modelo deve produzir (caixas `box_2d` de todos os vasos do gabarito). Os exemplos são escolhidos priorizando pacientes diferentes, já que a imagem consultada vem de um paciente inédito;
- **galeria de vasos por classe** (`RAG_GALLERY_PER_CLASS`, padrão 2): recortes ampliados de vasos típicos de cada classe (diâmetro próximo da mediana da classe);
- **estatísticas das classes**: diâmetro equivalente (µm) e razão de aspecto, calculados sobre as 16 mil anotações do COCO (inclusive das imagens sem arquivo local).

Isso melhora a coerência da resposta, principalmente em rótulos de classe e na interpretação do padrão morfológico. As imagens de exemplo vão com lado maior de 1280 px (`RAG_EXAMPLE_MAX_SIDE`) para que vasos pequenos continuem visíveis.

## Por que Neo4j foi usado

O Neo4j foi escolhido porque o problema não é só de arquivo, mas de relacionamento entre entidades.

### O que fica no grafo

O seed (`npm run neo4j:seed`) reconstrói o grafo do zero com:

- `(:Patient)<-[:FROM_PATIENT]-(:Image)`: a imagem guarda o `embedding` visual, dimensões, `mpp`, posição na lâmina e contagem de vasos por classe;
- `(:Annotation)-[:BELONGS_TO_IMAGE]->(:Image)` e `(:Annotation)-[:HAS_CATEGORY]->(:Category)`: cada anotação já vem pronta para o prompt (`box_2d` normalizado, polígono simplificado com até 16 pontos, centroide, área e diâmetro em µm);
- `(:Category)`: estatísticas de tamanho e forma de cada classe;
- índice vetorial `image_embedding` (cosseno) para a busca por similaridade.

O paciente de holdout (`RAG_HOLDOUT_PATIENTS`, padrão `Patient_001`) não entra no grafo: ele é o conjunto de teste da avaliação, o que evita vazamento de dados.

### Vantagens do Neo4j

- permite navegar por relações de forma natural;
- facilita recuperar contexto do caso mais parecido;
- organiza imagens, categorias e anotações sem depender apenas de busca por arquivo;
- ajuda a associar imagem bruta, imagem marcada, máscara e metadados do mesmo caso.

### O que o RAG recupera com Neo4j

O fluxo de recuperação consulta o índice vetorial (`db.index.vector.queryNodes`) com o embedding da imagem de entrada e depois usa o grafo para buscar as anotações dos exemplos e os vasos da galeria. Se o índice não existir, a busca cai para cosseno exaustivo, viável com poucas dezenas de imagens.

## Avaliação do acerto

`npm run evaluate` roda o pipeline nas imagens do paciente de holdout e compara com o gabarito COCO. O relatório fica em `reports/eval-<data>-<rótulo>-<modo>/` (`report.md`, `report.json` e as imagens anotadas).

Métricas calculadas:

- precisão, recall e F1 de detecção (casamento 1-para-1 por IoU de caixa ≥ 0,5; também em 0,3);
- F1 considerando a classe correta e acurácia de classe entre os vasos detectados;
- matriz de confusão entre as três classes, com vasos não detectados e falsos positivos;
- Dice e IoU de máscara (união dos polígonos do gabarito contra as elipses previstas);
- erro médio de contagem de vasos por imagem;
- varredura de limiar de confiança, recalculada sem novas chamadas ao modelo.

Opções úteis:

- `--limit 2`: avalia só as duas primeiras imagens (teste rápido e barato);
- `--label tiles-2x1`: rótulo livre para comparar execuções com configurações diferentes;
- `--mode oracle`: usa o próprio gabarito como predição. Valida as métricas (detecção = 100%) e mede o teto da aproximação caixa → elipse: Dice de máscara de 76,4% nas 10 imagens de holdout (239 vasos).

Para comparar configurações, altere as variáveis do `.env` (`LLM_MODEL`, `RAG_EXAMPLES`, `LLM_TILE_COLUMNS` etc.) e rode a avaliação com rótulos diferentes.

### Primeiro resultado real (02/12/2026)

Teste manual pelo Studio com `Patient_001/10.png` (16 vasos no gabarito: 12 não dilatados e 4 intermediários), modelo `google/gemini-3.1-flash-image`, imagem inteira e 2 exemplos do RAG:

- 14 vasos detectados (10 não dilatados e 4 intermediários);
- 10 das 14 caixas coincidem com o gabarito (IoU ≥ 0,5): precisão ≈ 71% e recall ≈ 63%;
- as caixas não foram copiadas dos exemplos (IoU médio de 0,04 e 0,004 com as imagens de exemplo).

É uma única imagem, então serve só como verificação de funcionamento; o número que vale para o TCC é o da avaliação completa nas 10 imagens. Esse teste também revelou que o modelo copiava `confidence: 1` dos gabaritos dos exemplos; os exemplos agora vão sem confiança, com instrução explícita para o modelo estimá-la.

### Próximos experimentos sugeridos

- Comparar o modelo atual, voltado a geração de imagens, com variantes comuns do Gemini (por exemplo `google/gemini-3.8-flash` e `google/gemini-3.1-pro-preview`), que tendem a localizar objetos melhor.
- Testar `LLM_TILE_COLUMNS=2` para vasos pequenos.
- Variar `RAG_EXAMPLES` (0, 1, 2, 3) para medir o ganho real dos exemplos few-shot.

## Como o TypeScript e Node.js são usados

O projeto está em TypeScript e roda em Node.js moderno.

### Por que TypeScript

- melhora a segurança de tipos no pipeline;
- ajuda a documentar o formato esperado de cada etapa;
- reduz erro de integração entre nós do grafo;
- facilita evolução do contrato JSON e dos schemas Zod.

### Por que Node.js

- executa facilmente scripts de preparação, seed e testes;
- integra bem com Sharp, Neo4j e LangChain;
- permite usar o sistema de módulos moderno (`type: module`);
- simplifica o fluxo de automação acadêmica e prototipagem.

### Como o projeto roda

Os scripts principais estão em `package.json`:

- `data:prepare`: prepara dataset e artefatos derivados;
- `neo4j:seed`: reconstrói o grafo com os dados locais (embeddings, anotações e índice vetorial);
- `evaluate`: mede o acerto no paciente de holdout;
- `test:unit`: testes que não dependem de Neo4j nem da OpenRouter;
- `analyze:image`: executa o fluxo principal;
- `test`: roda os testes com Node native test runner;
- `langgraph:serve`: expõe o grafo via LangGraph CLI.

## Fluxo técnico por etapa

### 1. Leitura da imagem

A imagem é carregada como base64 e normalizada. Isso permite padronizar a entrada para o restante do fluxo.

### 2. Embedding visual

O embedding ([src/services/vision.features.ts](src/services/vision.features.ts)) combina histogramas por canal em escala de raiz (a fluorescência concentra quase tudo em valores baixos), histograma de gradiente (textura), co-localização de canais (verde + vermelho dos vasos, azul da região CCL21+) e a distribuição espacial do sinal ordenada, que não depende de posição. O mesmo cálculo é usado no seed e na consulta.

### 3. Recuperação RAG

O serviço de RAG consulta o índice vetorial do Neo4j, seleciona os exemplos mais semelhantes e monta os exemplos few-shot, a galeria de vasos e as estatísticas das classes.

### 4. Montagem do prompt

O prompt recebe:

- instruções de comportamento;
- contexto do caso recuperado;
- modo de saída esperado;
- dimensões da imagem;
- regras sobre o formato JSON.

### 5. Chamada ao modelo

Dependendo da configuração, o fluxo usa texto puro ou multimodal.

### 6. Pós-processamento

- se a saída for contorno, o overlay local monta a imagem final;
- se a saída for imagem, o sistema salva a imagem retornada pela LLM;
- em ambos os casos o JSON também é preservado em `response/`.

### 7. Persistência

Os artefatos finais ficam na pasta `response/` na raiz do projeto:

- imagem final;
- JSON da resposta.

## Acertos do projeto

- Separação por paciente nas estruturas locais e nos dados derivados.
- Uso de RAG para trazer contexto específico do caso.
- Neo4j como base relacional para recuperar pacientes, imagens e anotações.
- Prompt JSON mais estável e fácil de testar.
- Tratamento de falhas do provedor com retry e sanitização.
- Suporte a dois modos de saída: contorno e imagem anotada.
- Persistência da resposta em artefatos separados para auditoria.

## Falhas e limitações encontradas

### Falhas técnicas

- O provedor às vezes devolve Markdown com cercas ```json, o que exigiu parser tolerante.
- O provedor pode rejeitar schemas muito rígidos ou combinações específicas de multimodal + structured output.
- O modelo às vezes devolve `id` numérico, exigindo schema mais flexível.
- A montagem local de overlay pode ficar visualmente distante do esperado se o contorno vier pequeno ou simplificado demais.

### Limitações do conjunto e do experimento

- Há limitação de dados disponíveis para teste real.
- O custo de chamadas multimodais é maior do que o fluxo somente textual.
- Respostas com imagem anotada tendem a ser mais caras e mais lentas.
- O contexto RAG melhora a precisão, mas não substitui validação visual e científica.

### Limitação orçamentária

Para obter melhores resultados, especialmente com imagem gerada pela IA, normalmente seria necessário:

- testar modelos mais fortes e mais caros;
- aumentar o número de tentativas com variações de prompt;
- comparar múltiplos modelos de visão;
- usar mais imagens de referência e mais contexto recuperado.

O projeto, porém, foi montado com restrição de orçamento e custo por chamada. Por isso, o fluxo atual privilegia:

- uso de um modelo único principal;
- prompts enxutos;
- RAG para reduzir desperdício de contexto;
- fallback local de overlay quando a imagem da IA não é necessária.

## Conclusão

O projeto foi estruturado para ser um protótipo funcional, auditável e extensível. O uso de TypeScript, Node.js, LangChain, OpenRouter, RAG e Neo4j permite separar bem cada responsabilidade do pipeline e facilita evolução posterior.

O fluxo atual cobre duas necessidades distintas:

- geração de contornos para montagem local;
- geração de imagem anotada pela própria LLM.

Essa separação é importante porque permite equilibrar custo, velocidade e qualidade visual de acordo com o objetivo da execução.
