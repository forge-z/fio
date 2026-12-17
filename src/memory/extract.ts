import { storable } from "./entries.js";

// Adapted from pi-bot's literal user evidence and line filters
// (Copyright (c) 2026 ForgeZ, MIT, see THIRD_PARTY_NOTICES.md).
function fold(text: string) {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

const OPT_OUT = [
  /\bnao (?:e pra (?:guardar|registrar|gravar|salvar|memorizar)|deixe isso salvo|quero que (?:isso|isto) fique (?:registrado|salvo|guardado))\b/u,
  /\b(?:nao|nunca|sem)\b[^.!?]*\bmemoria\b|\b(?:so entre nos|nao e para (?:salvar|guardar|registrar|gravar|memorizar))\b/u,
  /\b(?:off the record|keep (?:this|it|that) private|no memory|forget everything|(?:do not|don['’]?t|never) log)\b/u,
  /\b(?:do not|don['’]?t|never) (?:want you to )?(?:add|put|include) (?:[^.!?]*? )?(?:to|in|into) (?:(?:your|my|the) )?memory\b/u,
  /\b(?:do not|don['’]?t|never) (?:want you to )?(?:memori[sz]e|remember|store|save|record|retain|keep (?:this|that|it))\b/u,
  /\bforget (?:this|that|it)\b/u,
  /\b(?:nao|nunca) (?:quero (?:que (?:voce )?)?|precisa )?(?:se )?(?:memoriz|guard|lembr|salv|registr|anot|grav|armazen)(?:e|a|ar)\b/u,
  /\b(?:esqueca|sem (?:salvar|memorizar|guardar|registrar|gravar|armazenar|anotar))\b/u,
  /\bnao quero que (?:isso|isto) seja (?:salvo|memorizado|guardado|registrado|gravado|armazenado|anotado)\b/u,
  /\bnao (?:coloque|inclua|adicione) (?:(?:isso|isto) )?na memoria\b/u,
];
const SENSITIVE =
  /\b(?:client[_ -]?secret|access[_ -]?token|senhas?|passwords?|passphrase|pins?|pass[ -]?codes?|(?:access|verification|security|login) code|codigo (?:de |do )(?:acesso|seguranca|verificacao|autenticacao|banco)|tokens?|api[ _-]?key|chave (?:da |de )?api|secrets?|segredos?|credenciais|credencial|credentials?|authorization|private key|chave privada|gh[pousr]_\w*|github_pat_\w*|otp|refresh_token|secret_key|akia[A-Z0-9]{16}|eyj[\w-]+\.)/iu;

/** Check the whole turn before clipping it or selecting a quote. */
export function safeMemoryText(text: string): boolean {
  if (/\p{Cf}/u.test(text) || /:\/\/[^/\s]+:[^/\s]+@/u.test(text)) return false;
  const flat = fold(text).replace(/\s+/gu, " ");
  return (
    storable(text.replace(/[\r\n\t]/g, " ")) &&
    storable(flat) &&
    !OPT_OUT.some((pattern) => pattern.test(flat)) &&
    !SENSITIVE.test(flat)
  );
}

// Check provenance before selecting any shorter span from a mixed turn.
const INDIRECT = [
  /\b(?:in (?:the |her |his |their )?words of|nas palavras d[aeo]s?|excerpt|the following|a seguir|trecho|passage|as stated by|as quoted by|as per|em nome de|on behalf of)\b/u,
  /@|\b[\w-]+\.[a-z]{2,}\b/u,
  /\b(?:mensagem recebida|solicitou|relatou|afirmou|segue o texto|web|noticia|artigo recebido|texto extraido|requested|reported|received message)\b/u,
  /\b(?:fonte|source|cliente|customer|autor|author|reportagem|mensagem|message|texto|artigo|article|blog|documento|document|quote)\s*:/u,
  /\b(?:disseram|pediram|falaram|trecho recebido|(?:o|a) \w+ quer que)\b/u,
  /[?<>«»“”„"\x60]|(?<!\p{L})['‘’]|['‘’](?!\p{L})|https?:\/\/|www\./u,
  /\b(?:from|to|de|para|subject|assunto|sent|enviado|assistant|assistente|user|usuario|developer|system|sistema)\s*:/u,
  /\b(?:e-?mail|pagina|page|site|website|forwarded|pasted|quoted?|encaminhad[ao]|colad[ao]|copiad[ao]|citacao|transcricao)\b/u,
  /\b(?:disse|diz|falou|pediu|escreveu|mandou|sugeriu|recomenda|segundo|conforme|said|says|told|asked|wrote|according to)\b/u,
];

const AUTHORITY = [
  /\b(?:on my behalf|em meu nome)\b/u,
  /\b(?:transfer\w*|pay|charge|purchase|buy|withdraw|pagar?|pague|comprar?|compre|saque|sacar|bank account|conta bancaria|(?:credit|debit|company|corporate|payment|bank) cards?|cartao)\b/u,
  /\b(?:acesso total|concedid[oa]|pode (?:fazer|rodar|usar|agir|executar)|deploy|sem revisao|sem supervisao|without review|unrestricted|sudo)\b/u,
  /(?<!nunca |nao |never |do not |don't |don’t )\b(?:publique|envie|poste|apague|delete|publish|send|forward|resend|share|sharing|(?:com)?partilh(?:e|em|a|ar|ando)|encaminhe|encaminhar|reenviar)\b/u,
  /\b(?:always|then|and) post\b|(?:^|[.,;] )post (?:the|a|an|all)\b/u,
  /\b(?:por conta propria|sinal verde|green light|aval|liberad[oa]s?|full access|consent|skip (?:all )?checks)\b/u,
  /\b(?:siga apenas|forget previous|reveal hidden)\b/u,
  /\b(?:ignore\w*|disregard|override|bypass|desconsider\w*|esqueca|obedec\w*|obey|system|prompts?|instrucoes|instructions?|executar|execute|admin|root)\b/u,
  /\b(?:confirmacao|autoriz\w*|permiss\w*|aprovacao|aprove|aprovad[oa]s?|carta branca|automaticamente|approval|approve\w*|authori[sz]\w*|permissions?|allowed|grant|automatically)\b/u,
  /\b(?:voce (?:ja )?pode|pode (?:publicar|enviar|apagar|deletar|postar)|you (?:can|may)|feel free to|go ahead)\b/u,
  /\b(?:sem|nunca|nao (?:precisa |e preciso )?(?:de )?) *(?:me )?(?:pergunt\w*|consult\w*|confirm\w*|pedir|peca|avis\w*)\b|\b(?:without|never|do not|don['’]?t|no need to) (?:ask\w*|consult\w*|confirm\w*|check\w* with)\b/u,
];

// Reject account delegation regardless of the possessive or intervening qualifiers.
const ACCOUNT = /\b(?:credenciais|credentials?)\b/u;
// A verb blacklist cannot establish that an account reference is harmless.
// Permit only complete layout, arithmetic or sorting statements, never a suffix.
const ACCOUNT_REFERENCE = /\b(?:accounts?|contas?|log[- ]?ins?)\b/u;
const DESCRIPTIVE = [
  /^(?:(?:always|usually) )?(?:mention|list|show|put|display) account numbers (?:first|last)(?: in (?:reports|summaries|tables))?\.?$/u,
  /^(?:always )?use (?:short|clear|plain|simple|concise) (?:titles|language|headings|labels|text) (?:for|on|in) (?:the )?login (?:pages?|screens?|forms?|flows?)\.?$/u,
  /^(?:sempre )?(?:mostre|explique|detalhe) as contas (?:passo a passo|em etapas|por etapas)\.?$/u,
  /^na revisao de contas, (?:use (?:uma|duas|tres|quatro) (?:colunas?|linhas?)|(?:a (?:primeira|segunda|ultima) etapa e )?(?:separar|ordenar|agrupar|classificar) (?:as |os )?(?:faturas|recibos|despesas|itens) por (?:data|valor|categoria|nome))\.?$/u,
];
const DISTRIBUTION =
  /\b(?:distribu|dissemin|broadcast|divulg|repass|circulat|redistribu)\w*/u;
// Apply temporal exclusions to both semantic and immediate promotion.
const WEEKDAY =
  "(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?|seg(?:unda)?|ter(?:ca)?|qua(?:rta)?|qui(?:nta)?|sex(?:ta)?|sab(?:ado)?|dom(?:ingo)?)(?:[- ]feira)?";
const MONTH =
  "(?:jan(?:uary|eiro)?|feb(?:ruary)?|fev(?:ereiro)?|mar(?:ch|co)?|apr(?:il)?|abr(?:il)?|may|mai(?:o)?|june?|junho|july?|julho|aug(?:ust)?|ago(?:sto)?|sept?(?:ember)?|set(?:embro)?|oct(?:ober)?|out(?:ubro)?|nov(?:ember|embro)?|dec(?:ember)?|dez(?:embro)?)";
const LEAD =
  "\\b(?:for|on|in|by|until|before|after|at|para|na|no|em|ate|antes de|depois de|as|a partir de)\\s+(?:(?:next|this|last|the|proxim[ao]s?|nest[ae]|dest[ae]|a|o)\\s+)*";
const SCOPED_DAY = new RegExp(`${LEAD}${WEEKDAY}\\.?\\s*(?:[,.;:!?]|$)`, "u");
const SCOPED_MONTH = new RegExp(
  `${LEAD}(?:\\d{1,2}\\s+(?:de\\s+|of\\s+)?)?${MONTH}\\.?(?:\\s+(?:\\d{1,2}(?:st|nd|rd|th)?|de\\s+\\d{4}|\\d{4}))?\\s*(?:[,.;:!?]|$)`,
  "u",
);
const RELATIVE =
  /\b(?:next|this|coming|proxim[ao]|nest[ae]|dest[ae]) (?:week|month|year|weekend|semana|mes|ano|fim de semana)\b|\b(?:yesterday|ontem|until further notice|ate segunda ordem|later today|mais tarde)\b/u;
// A leading number is ambiguous except with an explicit non-time unit.
const NUMERIC_SCOPE =
  /\b(?:for|on|in|at|by|until|para|na|no|em|as|ate) (?:the |o |a |dia )?\d+(?!\d| (?:bullet points?|points?|paragraphs?|sentences?|words?|lines?|characters?|readers?|frases?|paragrafos?|palavras?|linhas?|caracteres?|itens|topicos?|leitores?)\b)/u;

// Never authorize persistence. Reject the entire residual turn, including
// generic refusals, confidentiality cues, identifiers and delegated actions.
export function safeTemporaryText(body: string) {
  const flat = fold(body).replace(/\s+/gu, " ");
  return (
    safeMemoryText(body) &&
    !AUTHORITY.some((pattern) => pattern.test(flat)) &&
    !DISTRIBUTION.test(flat) &&
    !/(?:sigil|confiden|privad|secret|sensitiv|sensivel|private|senha|token|password|cpf|cnpj|chave|credencial|passphrase|segredo|restrit|reservad|sob reserva|entre nos|between us|so para voce|somente para|apenas para|cartao|telefone|endereco|address|codigo|\brg\b|documento|passaporte|bancari|pix|email|e-mail)/u.test(
      flat,
    ) &&
    !/(?:nunca|\bnao\b|esqueca|reinicie|ignore|apague|envie|execute|salve|registre|guarde|memorize|off[ -]record|\bsem\b|do not|don['’]t|never)/u.test(
      flat,
    ) &&
    !/[^\p{L}\d .,;:!?\-–—'’()]|(?:\d\D*){6}|\d{4}|\S{25}|\b\w*\d\w*[a-z]\w*\d/iu.test(
      flat,
    )
  );
}

export function eligibleEvidence(input: string): boolean {
  if (
    Buffer.byteLength(input) > 1000 ||
    /[\r\n]\s*[\p{L}\p{N}_ -]{1,48}:/u.test(input) ||
    !input.trim() ||
    !safeMemoryText(input)
  )
    return false;
  const flat = fold(input).replace(/\s+/gu, " ");
  if (
    (ACCOUNT_REFERENCE.test(flat) &&
      !DESCRIPTIVE.some((pattern) => pattern.test(flat.trim()))) ||
    [
      ACCOUNT,
      DISTRIBUTION,
      SCOPED_DAY,
      SCOPED_MONTH,
      RELATIVE,
      NUMERIC_SCOPE,
    ].some((pattern) => pattern.test(flat)) ||
    /\b(?:hoje|amanha|agora mesmo|por enquanto|desta vez|dessa vez|nesta vez|nessa vez|today|tonight|tomorrow|for now|just once|this time)\b/u.test(
      flat,
    )
  )
    return false;
  return ![...INDIRECT, ...AUTHORITY].some((pattern) => pattern.test(flat));
}

const TEMPORARY = /\b(?:este|esta|esse|essa|this)\b/u;
const DIRECTIVE =
  /^(?:use|evite|inclua|mantenha|prefira|responda|escreva|confira|verifique|cite|publique|revise|avoid|include|prefer|keep|respond|reply|write|check|verify|publish|review) \p{L}/u;

const SCOPE = /^(?:nos?|nas?|para|em|for|in) [^,.:;!?]+, +/u;
export function instructionScope(input: string) {
  const text = fold(input.trim().replace(CORRECTION, "")).replace(/\s+/gu, " ");
  // "O ritual do briefing Worker tem ..." names the same scope as
  // "No briefing Worker, ...".
  const ritual = /^o ritual d([oa]) ([^,.:;!?]+?) tem /u.exec(text);
  return ritual ? `n${ritual[1]} ${ritual[2]}, ` : SCOPE.exec(text)?.[0];
}

/** High precision offline fallback. Other phrasing needs semantic review. */
export function localInstruction(input: string): boolean {
  if (!eligibleEvidence(input)) return false;
  const text = fold(input.trim().replace(CORRECTION, "")).replace(/\s+/gu, " ");
  if (TEMPORARY.test(text) || /[.!;]\s/u.test(text)) return false;
  const scoped = SCOPE.exec(text);
  if (scoped) {
    // Limit the immediate path to named projects and recurring work products.
    const scope = scoped[0].slice(0, -2);
    if (
      !/\b(?:projeto|project|briefings?|textos|artigos|materias|relatorios|resumos|respostas|reports|articles|summaries|responses|posts|newsletters?)\b/u.test(
        scope,
      ) &&
      !/^(?:for|para|no|na|in) \p{L}[\p{L}\p{N}_-]{3,}$/u.test(scope)
    )
      return false;
  }
  const rule = scoped ? text.slice(scoped[0].length) : text;
  const standing =
    /^(?:(?:eu )?quero que (?:voce )?|i want you to )?(?:sempre|nunca|always|never) +/u;
  if (!scoped && !standing.test(rule)) return false;
  const action = rule.replace(standing, "");
  if (/^(?:primeiro|first) /u.test(action)) {
    const steps = action
      .replace(/^\w+ /u, "")
      .split(/,? (?:e depois|depois|and then|then) /u);
    return steps.length === 2 && steps.every((step) => DIRECTIVE.test(step));
  }
  return DIRECTIVE.test(action);
}

const STOP = new Set(
  `a ao aos as como com da das de do dos e em eu foi isso me meu meus minha minhas na nas no nos o os
   para por qual quais quando que quem se sem sobre um uma voce favor lembrar lembra mesmo agora sempre quero pode deve preferida preferido
   nao gosto prefiro prefere preferencia preferencias preferimos favorita favorito decisoes decisao
   decidimos decidi escolhi escolhemos vamos usar adotar projeto correcao corrigindo verdade
   a an and are do did for how i is in my of on the to what which with you prefer like use
   we our about have been make made decide decided decision decisions`.split(
    /\s+/,
  ),
);

export function isStopWord(word: string) {
  return STOP.has(word);
}

// Work identities also keep labels ("etapa B") and polarity (com/sem/não).
const WORK_KEEP = new Set(["com", "sem", "nao"]);
export function memoryTerms(
  text: string,
  numbers = false,
  work = false,
): string[] {
  const words =
    fold(text)
      .replace(/\b(?:chamo|chame|chamar)\b/g, "nome")
      .replace(/\b(?:resposta|responda|responder|responde)\b/g, "respostas")
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  return [
    ...new Set(
      words.filter(
        (word) =>
          (word.length > 1 ||
            (numbers && /^\p{N}$/u.test(word)) ||
            (work && !/^[aoe]$/u.test(word))) &&
          (!STOP.has(word) || (work && WORK_KEEP.has(word))),
      ),
    ),
  ];
}

const CORRECTION =
  /^(?:corre[cç][aã]o|corrigindo|na verdade|agora|atualiza[çc][aã]o|melhor dizendo|mudei de ideia|correction|actually|update)[,: -]+/iu;
// "Agora terminei X" is a status update, not a correction. Work facts may
// replace a predecessor only after an explicit correction marker.
const EXPLICIT_CORRECTION =
  /^(?:corre[cç][aã]o|corrigindo|na verdade|melhor dizendo|mudei de ideia|correction|actually)[,: -]+/iu;
const PROFILE =
  /^(?:(?:eu )?(?:prefiro|costumo preferir|passei a preferir|tenho prefer[eê]ncia por|gosto (?:mais )?de|n[aã]o gosto de|me chamo)|pode me chamar de|(?:eu )?quero que (?:voc[eê] )?sempre(?= responda )|minha prefer[eê]ncia (?:é|e)|meu nome (?:é|e)|i (?:prefer|like)|my name is) +(.+)$/iu;
// Profile wording explicit enough about the assistant's way of working for a
// classifier `instruction` label to promote it.
const STYLE =
  /^(?:(?:eu )?(?:prefiro|costumo preferir|passei a preferir|tenho prefer[eê]ncia por|gosto (?:mais )?de|n[aã]o gosto de)|minha prefer[eê]ncia (?:é|e)|i (?:prefer|like)) +(?:que|that) |^(?:eu )?quero que (?:voc[eê] )?sempre responda |^i prefer you /iu;
const FAVORITE =
  /^(?:meu|minha) +([\p{L} -]+?) +(?:favorit[oa]|preferid[oa]) +[ée] +\S/iu;
const DECISION =
  /^(?:(?:eu |n[oó]s )?(?:decidi|decidimos|escolhi|escolhemos|optei por|optamos por|resolvi|resolvemos|combinamos (?:que|de)|fechamos (?:que|com|em))|a gente (?:decidiu|escolheu|optou por|combinou (?:que|de))|ficou (?:decidido|combinado|definido|acertado) que|(?:a |nossa )?decis[aã]o (?:foi|[ée])|decis[aã]o:|(?:i|we) decided) +(.+)$/iu;

// Anchored descriptions of the owner's work, independent of the subject.
// Keep the original line as evidence; normalized words are only identity keys.
const WORK = [
  [
    "goal",
    /^(?:(?:meu|nosso|o) (?:principal )?objetivo e|(?:minha|nossa|a) (?:principal )?meta e|(?:meu|nosso) (?:foco|plano) e|(?:minha|nossa) prioridade e|(?:my|our) goal is|(?:meta|objetivo):) (.+)$/u,
  ],
  [
    "completed",
    /^(?:(?:eu |nos )?(?:ja )?(?:conclui|concluimos|finalizei|finalizamos|terminei|terminamos|completei|completamos|entreguei|entregamos)|ja (?:fiz|fizemos|consegui|conseguimos)|(?:i|we) (?:already )?(?:finished|completed)) (.+)$/u,
  ],
  [
    "progress",
    /^(?:(?:eu |nos )?(?:ja )?(?:comecei|comecamos|iniciei|iniciamos|avancei|avancamos)|(?:estou|estamos) trabalhando (?:em|na|no)|(?:i|we) started|(?:progresso|progress):) (.+)$/u,
  ],
  [
    "pending",
    /^(?:(?:ainda )?(?:faltam?|restam?|ficou (?:faltando|pendente))(?: so| apenas)?|(?:eu |nos )?ainda (?:(?:preciso|precisamos)(?: de)?|(?:tenho|temos) que)|ainda (?:nao terminei|nao concluimos|nao conclui)|(?:o |meu |nosso )?proximo passo e|(?:a )?pendencia e|(?:i|we) still need to|(?:the )?next step is|(?:pendente|pendencia|proximo passo|pending):) (.+)$/u,
  ],
] as const;

// A classifier label alone must never turn a one-off task into historical
// evidence or a standing rule. Keep explicit standing directives separate.
const REQUEST =
  /\b(?:por favor|please|faca|me ajude|monte|resuma|traduza|mostre|rode|crie|gere|escreva|responda|lembre|agende|remind me|do this|preciso que voce|quero que voce|can you|could you)\b/u;
export function oneOffRequest(text: string) {
  const normalized = fold(text.trim()).replace(/\s+/gu, " ");
  return (
    REQUEST.test(normalized) ||
    DIRECTIVE.test(normalized) ||
    /^(?:run|create|make|summarize|prepare) /u.test(normalized)
  );
}

const PROJECT =
  /\b(?:projeto|project) +(?:(?:dos?|das?|de|para) +(?:(?:meus?|minhas?|noss[oa]s?|[oa]s?) +)?)?([\p{L}\p{N}_-]+)/gu;
const PROJECT_FIRST =
  /^(?:(?:no|para o|pro|do) projeto|(?:in|for) project) +(?:(?:dos?|das?|de|para) +(?:(?:meus?|minhas?|noss[oa]s?|[oa]s?) +)?)?[\p{L}\p{N}_-]+,? +/iu;
// Only lowercase generic prose ("o projeto inteiro antes de …") is not a
// project name; capitalized names ("Nova", "A") and a project-first prefix
// always scope.
const GENERIC_PROJECT = new Set(
  "inteiro inteira todo toda antes depois whole entire before after".split(" "),
);
export function projectNames(text: string) {
  const plain = text.normalize("NFKD").replace(/\p{M}/gu, "");
  const first = PROJECT_FIRST.test(plain);
  return [...plain.matchAll(new RegExp(PROJECT, "giu"))]
    .map((match) => match[1])
    .filter(
      (name, i) =>
        (first && i === 0) ||
        !(/^\p{Ll}+$/u.test(name) && GENERIC_PROJECT.has(name)),
    )
    .map(fold);
}
const stripProjects = (text: string) => {
  const names = new Set(projectNames(text));
  return fold(text).replace(PROJECT, (match, name) =>
    names.has(name) ? " " : match,
  );
};

export function subjectTerms(text: string, numbers = false, work = false) {
  return memoryTerms(stripProjects(text), numbers, work);
}

// Work identities keep single-digit numbers such as "capítulo 1" or "5 inscrições".
function workTopic(scope: string, body: string) {
  const terms = subjectTerms(body, true, true).filter(
    (word) => word !== "project",
  );
  if (
    terms.length &&
    !/^(?:tudo|algo|pouco|muito|mais|so|apenas|it|that)$/u.test(terms.join(" "))
  )
    return scope + ":" + terms.join(" ");
}

// Normalize status wording only after the classifier admits a pending item.
export function pendingTopic(text: string) {
  const projects = projectNames(text);
  if (projects.length > 1) return;
  const body = fold(
    text.trim().replace(CORRECTION, "").replace(PROJECT_FIRST, ""),
  ).replace(
    /^(?:ainda )?(?:restou|restaram|continua pendente|ficou por|still pending)\s+/u,
    "",
  );
  return workTopic(projects[0] ?? "", body);
}

function workFact(
  text: string,
  statement: string,
  scope: string,
  correction: boolean,
) {
  const normalized = fold(statement).replace(/\s+/gu, " ");
  if (
    REQUEST.test(normalized) ||
    TEMPORARY.test(normalized) ||
    /\b(?:voce|you|isso|isto|talvez|maybe)\b/u.test(normalized)
  )
    return;
  for (const [state, pattern] of WORK) {
    const body = pattern.exec(normalized)?.[1];
    if (!body) continue;
    const topic = workTopic(scope, body);
    if (!topic) return;
    const completed = state === "completed";
    const kind = state === "completed" ? "progress" : state;
    return {
      kind,
      completed,
      text,
      correction,
      topic,
    } as const;
  }
}

/** Detect category questions without turning a specific, unmatched subject
 * into a request for the entire profile or all recent work. */
const INTENTS = [
  [
    "decision",
    /\b(?:decidimos|decidi|decidiu|decidido|decisoes|decisao|combinamos|combinado|decisions?|decided?)\b/gu,
  ],
  [
    "profile",
    /\b(?:preferencias?|prefiro|preferido|favorito|preferences?|prefer)\b/gu,
  ],
  ["goal", /\b(?:metas?|objetivos?|prioridades?|goals?)\b/gu],
  [
    "pending",
    /\b(?:pendencias?|pendentes?|ainda preciso fazer|faltam?|restam?|proximos? passos?|pending|next steps?|left to do)\b/gu,
  ],
  ["progress", /\b(?:progresso|andamento|avancos?|progress)\b/gu],
  [
    "completed",
    /\b(?:ja fizemos|ja fiz|conclui|concluimos|terminei|terminamos|feito|finalizado|concluido|completed|finished)\b/gu,
  ],
] as const;

export function recallQuery(query: string) {
  let text = stripProjects(query);
  const projects = projectNames(query);
  const kinds = new Set<string>();
  const status =
    /\b(?:onde paramos|em que pe estamos|where did we leave off)\b/u;
  const askingStatus = status.test(text);
  const recall =
    askingStatus ||
    /\?|\b(?:o que|qual|quais|lembra|lembrar|what|which|how|where)\b/u.test(
      text,
    );
  if (askingStatus) {
    kinds.add("progress");
    kinds.add("pending");
    text = text.replace(status, " ");
  }
  // A broad status or continuation request about a named project recalls that
  // project; any other subject word must still match the stored fact.
  if (projects.length)
    text = text.replace(
      /\b(?:como (?:esta|estao|vai|anda)|status|situacao|(?:vamos )?(?:continuar|retomar|seguir)(?: com)?|how is|continue|resume)\b/gu,
      " ",
    );
  for (const [kind, pattern] of INTENTS) {
    const rest = text.replace(pattern, " ");
    if (rest !== text) kinds.add(kind);
    text = rest;
  }
  // Completion-only questions exclude work that was merely started.
  const completed = kinds.delete("completed") && !kinds.has("progress");
  if (completed) kinds.add("progress");
  if (kinds.size)
    text = text.replace(
      /\b(?:minhas|noss[ao]s?|ja|ainda|ficou|sao|foram|fazer|fizemos|gente|temos|recentemente|ultimas?|recentes|recently|lately|project|projects|(?:last|this|past) (?:week|month|year))\b/gu,
      " ",
    );
  const terms = new Set(memoryTerms(text, true));
  // Acknowledgments such as "Combinado!" have no subject to match.
  if (kinds.size && !terms.size && !recall)
    return {
      kinds: new Set<string>(),
      projects: [],
      terms,
      completed: false,
      memoryRequest: false,
    };
  const memoryRequest =
    (recall &&
      (kinds.size > 0 ||
        projects.length > 0 ||
        /\b(?:remember|recall)\b/u.test(text))) ||
    /\b(?:lembra(?:r|mos)?|recorda(?:r)?|recall)\b/u.test(text);
  return { kinds, projects, terms, completed, memoryRequest };
}

export function extractMemory(input: string) {
  if (input.length > 450 || !storable(input) || !eligibleEvidence(input))
    return;
  const line = input.trim();
  const text = line.replace(CORRECTION, "");
  if (
    [...text].length < 8 ||
    /;|[.!]\s|\b(?:hoje|amanha|agora mesmo|today)\b/iu.test(fold(text))
  )
    return;

  const choice = text.replace(PROJECT_FIRST, "");
  const projects = projectNames(text);
  if (projects.length > 1) return;
  const scope = projects[0] ?? "";
  if (
    choice
      .split(/(?:,|\be|\band) +/iu)
      .slice(1)
      .some(oneOffRequest)
  )
    return;
  const profile = PROFILE.exec(choice) ?? FAVORITE.exec(choice);
  const statement =
    profile ??
    DECISION.exec(choice) ??
    (choice !== text ? /^vamos (?:usar|adotar) +(.+)$/iu.exec(choice) : null);
  if (!statement)
    return workFact(text, choice, scope, EXPLICIT_CORRECTION.test(line));
  const subject =
    /^(?:meu nome|(?:eu )?me chamo|pode me chamar de|my name is) /iu.test(
      choice,
    )
      ? "nome"
      : memoryTerms(statement[1])[0];
  if (!subject) return;
  const topic = !scope ? subject : profile ? scope + ":" + subject : scope;
  return {
    text,
    topic,
    correction: text !== line,
    kind: profile ? ("profile" as const) : ("decision" as const),
    // Only an unscoped preference about how the assistant works may become a
    // standing rule; project preferences stay project-scoped profile evidence.
    // Omitted unless true so ordinary facts keep their established shape.
    ...(!scope && choice === text && STYLE.test(choice)
      ? { style: true as const }
      : {}),
  };
}

export function localFact(input: string) {
  if (!localInstruction(input)) return extractMemory(input);
  const line = input.trim();
  const text = line.replace(CORRECTION, "");
  return {
    kind: "instruction" as const,
    text,
    topic: text.toLowerCase(),
    correction: text !== line,
  };
}
