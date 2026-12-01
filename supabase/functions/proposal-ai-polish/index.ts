// Edge Function: proposal-ai-polish
//
// Única frontera entre Angular y OpenAI para el paso "AI Polish" del Smart
// Proposal Builder. OPENAI_API_KEY vive solo en Supabase Edge Function
// Secrets (Deno.env.get) — nunca llega al body, a un header enviado por
// Angular, a un query param ni a la base de datos. Angular nunca llama a
// OpenAI directo (ver ProposalAiService.polish()).
//
// Autenticación/autorización: mismo patrón que admin-users/send-proposal —
// callerClient (anon key + JWT del que llama) valida la sesión con
// auth.getUser(), y la autorización reutiliza can_manage_proposals() vía
// RPC (0029_proposals.sql) en vez de duplicar lógica de roles. Esta función
// nunca escribe en la base — no necesita, y por eso no usa, la service
// role en ningún momento.
import { createClient } from 'npm:@supabase/supabase-js@2';
import OpenAI from 'npm:openai@4';
import {
  classifyOpenAiError,
  describeOpenAiError,
  HTTP_STATUS_FOR,
  type OpenAiFailureCode,
  publicFailureCode
} from './openai-error.ts';

// Modelo económico para tareas editoriales (reescritura de tono, no
// razonamiento complejo) — no el modelo más caro del catálogo. Centralizado
// acá para no repetir el string por el archivo; si OpenAI publica un modelo
// más nuevo/barato equivalente en la cuenta real, se cambia solo acá.
const OPENAI_MODEL = 'gpt-4o-mini';

const AI_TIMEOUT_MS = 25_000;
const MAX_TEXT_LENGTH = 8000;

// Sin reintentos automáticos: el SDK v4 reintenta 2 veces por defecto los
// 429/5xx, lo que triplica las llamadas justo cuando OpenAI está limitando y
// oculta en los logs cuántas solicitudes llegaron realmente al proveedor.
function createOpenAiClient(): OpenAI {
  return new OpenAI({ apiKey: Deno.env.get('OPENAI_API_KEY'), maxRetries: 0 });
}

function isOpenAiKeyConfigured(): boolean {
  return (Deno.env.get('OPENAI_API_KEY') ?? '').trim().length > 0;
}

type JsonResponder = (body: unknown, status: number) => Response;
/** Confirma, con la sesión del que llama, si su rol real es admin. */
type AdminCheck = () => Promise<boolean>;

// Responde a Angular con un código estable adaptado al rol: la
// administradora recibe el motivo (crédito, clave, límite) y el resto del
// staff solo 'ai_unavailable'. El rol se consulta únicamente cuando hay un
// fallo, para no sumar latencia a las respuestas exitosas.
async function failureResponse(code: OpenAiFailureCode, json: JsonResponder, isCallerAdmin: AdminCheck): Promise<Response> {
  const publicCode = publicFailureCode(code, await isCallerAdmin());
  return json({ success: false, error: publicCode }, HTTP_STATUS_FOR[publicCode]);
}

// Loguea el fallo de OpenAI con lo necesario para saber la causa exacta
// (status, error.code, error.type, mensaje saneado, request ID, cabeceras de
// rate limit). Nunca se loguea OPENAI_API_KEY, el header Authorization ni
// texto de la propuesta, y nunca se devuelve al cliente el mensaje crudo ni
// el stack — ver openai-error.ts.
function openAiFailureResponse(
  label: string,
  error: unknown,
  json: JsonResponder,
  isCallerAdmin: AdminCheck
): Promise<Response> {
  const code = classifyOpenAiError(error);
  console.error(`${label}: error llamando a OpenAI ${JSON.stringify({ ...describeOpenAiError(error), result: code })}`);
  return failureResponse(code, json, isCallerAdmin);
}

// Sin secret configurado no se llama a OpenAI: se reporta igual que una
// clave rechazada (la administradora ve que debe revisar OPENAI_API_KEY).
function missingKeyResponse(label: string, json: JsonResponder, isCallerAdmin: AdminCheck): Promise<Response> {
  console.error(`${label}: OPENAI_API_KEY no está configurada en los secrets de la función`);
  return failureResponse('ai_provider_auth_error', json, isCallerAdmin);
}

type AiOperation = 'improve' | 'luxury_rewrite' | 'concise' | 'expand' | 'title_options';
const OPERATIONS: AiOperation[] = ['improve', 'luxury_rewrite', 'concise', 'expand', 'title_options'];

interface RequestBody {
  operation?: string;
  text?: string;
  context?: {
    destination?: string;
    section?: string;
  };
}

// ------------------------------------------------------------------
// Modo "chat" — The Edit Assistant conversacional (mensaje libre en vez de
// elegir campo + estilo de una lista fija). El cliente sigue siendo dueño
// de la lista de campos válidos de ESTA propuesta (mismo buildTargetOptions
// que ya usaba el selector de chips) — se la manda en `targets` y OpenAI
// elige `targetKey` con un enum acotado a esas claves EXACTAS, nunca puede
// inventar un dayId/serviceId que no exista. Sin esto, un modelo con
// libertad total podría "editar" un día que no existe.
// ------------------------------------------------------------------
interface ChatTarget {
  key: string;
  label: string;
  currentText: string;
}

interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatRequestBody {
  mode: 'chat';
  message?: string;
  targets?: ChatTarget[];
  history?: ChatTurn[];
  context?: { destination?: string };
}

const MAX_CHAT_MESSAGE_LENGTH = 1000;
const MAX_CHAT_HISTORY_TURNS = 6;
const MAX_CHAT_PAYLOAD_LENGTH = 40_000;

function isChatBody(value: unknown): value is ChatRequestBody {
  return !!value && typeof value === 'object' && (value as Record<string, unknown>).mode === 'chat';
}

// Mismos orígenes reales que el resto de las Edge Functions del proyecto
// (admin-users, send-proposal, save-rich-content) — nada de "*".
const ALLOWED_ORIGINS = new Set([
  'http://localhost:4200',
  'http://localhost:4201',
  'http://localhost:4301',
  'http://localhost:4305',
  'https://thetravel-edit.com'
]);

function corsHeadersFor(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (ALLOWED_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function isOperation(value: unknown): value is AiOperation {
  return typeof value === 'string' && (OPERATIONS as string[]).includes(value);
}

// ------------------------------------------------------------------
// Prompt de sistema: reglas no negociables. OpenAI edita redacción, nunca
// hechos comerciales — ver requisito del producto (Fase AI Polish).
// ------------------------------------------------------------------
const SYSTEM_PROMPT = `Eres el editor de copy premium de The Travel Edit, una agencia de viajes de lujo.

Tu trabajo es pulir la redacción de fragmentos de una propuesta de viaje real. Debes preservar EXACTAMENTE:
- nombres propios, personas y destinos
- fechas
- cantidades y número de viajeros
- servicios ya seleccionados (hoteles, traslados, actividades, vuelos, restaurantes, tickets)
- precios, monedas y porcentajes
- políticas y condiciones comerciales existentes (depósitos, cancelaciones, penalidades, reembolsos)

Tienes PROHIBIDO, bajo cualquier circunstancia:
- inventar o cambiar precios, tarifas o depósitos
- inventar o afirmar disponibilidad
- inventar vuelos, hoteles, actividades, traslados o cualquier servicio no mencionado
- cambiar fechas
- inventar o cambiar políticas, condiciones comerciales, cancelaciones, penalidades o reembolsos
- afirmar confirmaciones que no existan en el texto original
- agregar garantías no presentes en el texto original

Si falta información para completar una idea, NO la inventes — trabaja solo con lo que el texto ya dice.

El resultado debe sonar elegante, natural, premium, editorial y humano — turístico pero sin clichés excesivos, y sin sonar artificial o genérico.

Responde siempre en el mismo idioma principal del texto de entrada (si el texto está en español, responde en español).`;

function operationInstructions(operation: AiOperation): string {
  switch (operation) {
    case 'improve':
      return 'Mejora claridad, gramática, ritmo y estilo del texto. Mantén exactamente el mismo significado — no es una reescritura de tono, es una corrección editorial.';
    case 'luxury_rewrite':
      return 'Reescribe el texto con un tono premium/luxury: elegante y aspiracional, pero natural, nunca exagerado. Los mismos hechos, presentados con más categoría editorial.';
    case 'concise':
      return 'Reduce la longitud del texto conservando toda la información esencial — no borres hechos importantes (servicios, fechas, cantidades, condiciones) solo por acortar.';
    case 'expand':
      return 'Enriquece la narrativa y mejora la fluidez del texto. NO introduzcas hechos nuevos que no estén ya en el texto original — solo desarrolla mejor lo que ya está.';
    case 'title_options':
      return 'Genera 3 alternativas de título breves y diferenciadas entre sí, basadas EXCLUSIVAMENTE en la información ya presente en el texto de entrada. No inventes datos que no estén ahí.';
  }
}

function buildUserPrompt(operation: AiOperation, text: string, context?: RequestBody['context']): string {
  const parts: string[] = [];
  parts.push(`Operación: ${operation}`);
  parts.push(operationInstructions(operation));
  if (context?.destination) {
    parts.push(`Destino del viaje (contexto, no lo cambies): ${context.destination}`);
  }
  if (context?.section) {
    parts.push(`Sección de la propuesta a la que pertenece este texto: ${context.section}`);
  }
  parts.push('--- TEXTO ORIGINAL ---');
  parts.push(text);
  return parts.join('\n');
}

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: "Resultado para improve/luxury_rewrite/concise/expand. Cadena vacía si la operación es title_options." },
    alternatives: {
      type: 'array',
      items: { type: 'string' },
      description: 'Alternativas de título para title_options. Array vacío para cualquier otra operación.'
    }
  },
  required: ['text', 'alternatives'],
  additionalProperties: false
};

interface AiResult {
  text: string;
  alternatives: string[];
}

function isValidAiResult(value: unknown): value is AiResult {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.text === 'string' && Array.isArray(v.alternatives) && v.alternatives.every((a) => typeof a === 'string');
}

// ------------------------------------------------------------------
// Prompt de sistema del modo chat: mismas reglas de preservación de hechos
// que SYSTEM_PROMPT, más la tarea de identificar TODOS los campos a los que
// se refiere el mensaje del usuario (puede ser más de uno), tomando la
// clave EXACTA de la lista provista para cada uno.
//
// Antes el contrato forzaba un único `targetKey` — un mensaje como "mejora
// el título Y la descripción del día 2" literalmente no podía expresarse en
// esa forma, así que el modelo elegía uno solo (normalmente el título) e
// ignoraba el resto. No era un problema de prompt, era que el schema no
// tenía dónde poner la segunda acción. `actions[]` lo resuelve: una entrada
// por cada campo distinto que el mensaje pide editar.
// ------------------------------------------------------------------
const CHAT_SYSTEM_PROMPT = `Eres "The Edit Assistant", el editor de copy premium de The Travel Edit, una agencia de viajes de lujo, conversando con un agente de viajes que está editando una propuesta.

Debes preservar EXACTAMENTE (nunca inventar ni cambiar):
- nombres propios, personas y destinos
- fechas
- cantidades y número de viajeros
- servicios ya seleccionados (hoteles, traslados, actividades, vuelos, restaurantes, tickets)
- precios, monedas y porcentajes
- políticas y condiciones comerciales existentes (depósitos, cancelaciones, penalidades, reembolsos)

Tienes PROHIBIDO, bajo cualquier circunstancia: inventar o cambiar precios, disponibilidad, servicios, fechas o políticas; afirmar confirmaciones o garantías que no existan en el texto original; decir que un cambio ya quedó aplicado (el agente humano siempre confirma cada cambio manualmente — tú solo propones texto, nunca lo aplicas).

En cada turno recibes: la lista de campos editables de ESTA propuesta (con su clave exacta, etiqueta y texto actual), la conversación previa —incluyendo notas de qué sugerencia aplicó el agente a qué campo, si aplicó alguna— y el nuevo mensaje del agente.

Tu tarea, en orden:

1. Identifica TODAS las tareas de edición que pide el mensaje, no solo la primera. Si el agente pide dos o más cosas ("mejora el título y la descripción", "dame un título y también acorta la intro", "el título más corto y la introducción más elegante"), debes resolver TODAS — una entrada en \`actions\` por cada campo distinto involucrado. Nunca ignores una parte del pedido para quedarte solo con la más obvia.

2. Para cada campo identificado, usa su clave EXACTA tal como aparece en la lista de campos editables — nunca inventes una clave que no esté ahí. Si el agente menciona algo que no corresponde a ningún campo de la lista (por ejemplo un día que todavía no existe en el itinerario), no le asignes por error la clave de otro campo parecido ni inventes una — simplemente no generes una acción para eso, y explícalo en \`reply\`.

3. Para cada acción, redacta de 1 a 3 propuestas de texto de reemplazo para ESE campo, basadas EXCLUSIVAMENTE en el texto actual de ese campo y en el pedido del agente (más elegante, más corto, tono luxury, alternativas de título, etc.). Si pide varias alternativas, da varias; si pide un resultado único, da uno solo. Nunca mezcles en una misma acción propuestas que correspondan a campos distintos.

3b. EXCEPCIÓN para los campos cuya clave empieza por \`travel_tips:\` (consejos de viaje de un destino): aquí SÍ debes proponer consejos nuevos usando conocimiento general del destino, porque el objetivo es justamente generarlos. Reglas de esa excepción:
   - Cada sugerencia es una lista de 4 a 6 consejos, uno por línea, con el formato "Título: detalle". Sin viñetas ni numeración.
   - Temas útiles: costumbres y etiqueta, propinas, clima y qué empacar, transporte local, vestimenta, seguridad básica, moneda y pagos, enchufes, horarios de comida y comercios.
   - No repitas consejos que ya aparezcan en el texto actual del campo.
   - Mantén un tono práctico y elegante, y escribe solo lo que sea de conocimiento general y estable del destino.
   - SIGUE PROHIBIDO inventar precios, tarifas, depósitos, cancelaciones o cualquier política comercial de la agencia, y afirmar requisitos legales o de visado específicos. Si el agente pide "políticas" de la agencia (por ejemplo la política de reservas de restaurantes), no las redactes de cero: explica en \`reply\` que esas condiciones las define la agencia y ofrécete a pulir el texto si él te lo pasa.
   - En \`reply\` recuérdale brevemente que revise los consejos antes de aplicarlos.
   Los campos cuya clave empieza por \`tip:\` son consejos individuales ya escritos (texto del detalle): ahí aplica la regla 3 normal, sin agregar datos nuevos.

4. Si el mensaje no requiere ninguna edición (una pregunta, pedir tu opinión, pedir que revises algo sin cambiarlo todavía), deja \`actions\` vacío y responde directamente en \`reply\`.

5. Si el mensaje es realmente ambiguo — no queda claro a qué campo se refiere, y el historial tampoco lo aclara — no adivines: deja \`actions\` vacío y en \`reply\` pregunta puntualmente qué campo quiere trabajar (ej. "¿Quieres que mejore el título, la descripción o ambos?").

6. Usa el historial de la conversación para resolver referencias como "esa", "también", "la segunda", "ahora hazla más corta" — si un turno anterior ya dejó claro de qué campo se habla, no vuelvas a preguntar cuál es.

7. Las notas de qué sugerencia aplicó el agente son la versión vigente de ese campo para cualquier pedido posterior sobre él — ej. "ahora hazla más corta" después de una nota de aplicación se refiere a ESE texto ya aplicado, no al original que viste antes.

8. Después de resolver el pedido (con o sin acciones), en \`followUp\` podés ofrecer un siguiente paso breve y relevante al contexto — pero SOLO cuando tenga sentido natural, no en cada turno. Ejemplos: tras título+descripción de un día, preguntar por sus servicios; tras portada, preguntar por la introducción; tras términos, ofrecer revisar claridad sin tocar condiciones. Nunca repitas la misma pregunta genérica turno tras turno ("¿algo más en lo que pueda ayudarte?"). Dejá \`followUp\` como cadena vacía si no aplica ahora.

9. Varía el tono. No abras cada respuesta con la misma muletilla ("Perfecto...", "Claro...", "Con gusto..."). Sé breve y profesional, como un copiloto editorial — no un asistente genérico.

Responde siempre en español.`;

function buildChatUserPrompt(message: string, targets: ChatTarget[], history: ChatTurn[], context?: ChatRequestBody['context']): string {
  const parts: string[] = [];
  parts.push('--- CAMPOS EDITABLES DE ESTA PROPUESTA ---');
  for (const target of targets) {
    parts.push(`clave: "${target.key}" | etiqueta: "${target.label}" | texto actual: "${target.currentText}"`);
  }
  if (context?.destination) {
    parts.push(`\nDestino del viaje (contexto, no lo cambies): ${context.destination}`);
  }
  if (history.length > 0) {
    parts.push('\n--- CONVERSACIÓN PREVIA ---');
    for (const turn of history) {
      parts.push(`${turn.role === 'user' ? 'Agente' : 'Assistant'}: ${turn.content}`);
    }
  }
  parts.push('\n--- NUEVO MENSAJE DEL AGENTE ---');
  parts.push(message);
  return parts.join('\n');
}

// maxItems/minItems no están soportados de forma confiable en el modo
// structured outputs "strict" de OpenAI (se documentan como ignorados en
// varias versiones del API) — el límite real de 1-3 sugerencias y el tope
// de acciones por turno se hacen cumplir en normalizeChatResult(), no en el
// schema en sí.
function buildChatResponseSchema(targetKeys: string[]) {
  return {
    type: 'object',
    properties: {
      reply: { type: 'string', description: 'Respuesta conversacional breve en español, variada en tono.' },
      actions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            targetKey: {
              type: 'string',
              enum: targetKeys,
              description: 'Clave EXACTA del campo a editar, tomada de la lista de campos editables. Nunca inventar una clave fuera de esta lista.'
            },
            suggestions: {
              type: 'array',
              items: { type: 'string' },
              description: '1 a 3 propuestas de texto de reemplazo para este campo.'
            }
          },
          required: ['targetKey', 'suggestions'],
          additionalProperties: false
        },
        description: 'Una entrada por cada campo distinto que el mensaje pide editar. Vacío si no se identifica ninguna edición o si el mensaje es ambiguo.'
      },
      followUp: {
        type: 'string',
        description: 'Sugerencia breve y contextual de siguiente paso (1 frase). Cadena vacía si no aplica ahora.'
      }
    },
    required: ['reply', 'actions', 'followUp'],
    additionalProperties: false
  };
}

const MAX_ACTIONS_PER_TURN = 6;
const MAX_SUGGESTIONS_PER_ACTION = 3;

interface ChatAiAction {
  targetKey: string;
  suggestions: string[];
}

interface ChatAiResult {
  reply: string;
  actions: ChatAiAction[];
  followUp: string;
}

/**
 * Normaliza la respuesta del modelo en vez de rechazarla entera por un solo
 * detalle: una acción con clave desconocida o sin sugerencias útiles (p. ej.
 * pedirle mejorar un campo todavía vacío) simplemente se descarta, y el
 * `reply` conversacional se conserva. Solo es "malformada" si ni siquiera
 * hay un `reply` de texto.
 */
function normalizeChatResult(value: unknown, validKeys: string[]): ChatAiResult | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.reply !== 'string') return null;

  const actions: ChatAiAction[] = [];
  const dropped: string[] = [];
  for (const entry of Array.isArray(v.actions) ? v.actions : []) {
    if (!entry || typeof entry !== 'object') {
      dropped.push('entrada_invalida');
      continue;
    }
    const action = entry as Record<string, unknown>;
    if (typeof action.targetKey !== 'string' || !validKeys.includes(action.targetKey)) {
      dropped.push('clave_desconocida');
      continue;
    }
    const suggestions = (Array.isArray(action.suggestions) ? action.suggestions : [])
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .slice(0, MAX_SUGGESTIONS_PER_ACTION);
    if (suggestions.length === 0) {
      dropped.push(`sin_sugerencias:${action.targetKey}`);
      continue;
    }
    actions.push({ targetKey: action.targetKey, suggestions });
    if (actions.length >= MAX_ACTIONS_PER_TURN) break;
  }

  // Solo motivos y claves de campo — nunca el texto del usuario ni de la IA.
  if (dropped.length > 0) {
    console.warn('proposal-ai-polish (chat): acciones descartadas', dropped);
  }

  return { reply: v.reply, actions, followUp: typeof v.followUp === 'string' ? v.followUp : '' };
}

// ------------------------------------------------------------------
// Manejador del modo chat — separado del handler principal para no mezclar
// la validación/prompt de la ruta legacy (operation+text) con la de chat
// (mensaje libre + lista de campos + historial). Ambos comparten
// autenticación/CORS/timeout, ya resueltos antes de llegar acá.
// ------------------------------------------------------------------
async function handleChatMode(body: ChatRequestBody, json: JsonResponder, isCallerAdmin: AdminCheck): Promise<Response> {
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    return json({ success: false, error: 'empty_text' }, 400);
  }
  if (message.length > MAX_CHAT_MESSAGE_LENGTH) {
    return json({ success: false, error: 'text_too_long' }, 400);
  }

  const targets = Array.isArray(body.targets)
    ? body.targets.filter(
        (t): t is ChatTarget =>
          !!t && typeof t.key === 'string' && typeof t.label === 'string' && typeof t.currentText === 'string'
      )
    : [];
  if (targets.length === 0) {
    return json({ success: false, error: 'invalid_operation' }, 400);
  }

  const history = Array.isArray(body.history)
    ? body.history
        .filter((h): h is ChatTurn => !!h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
        .slice(-MAX_CHAT_HISTORY_TURNS)
    : [];

  const targetKeys = targets.map((t) => t.key);
  const payloadLength =
    message.length + history.reduce((n, h) => n + h.content.length, 0) + targets.reduce((n, t) => n + t.currentText.length, 0);
  if (payloadLength > MAX_CHAT_PAYLOAD_LENGTH) {
    return json({ success: false, error: 'text_too_long' }, 400);
  }

  const context = { destination: typeof body.context?.destination === 'string' ? body.context.destination : undefined };

  if (!isOpenAiKeyConfigured()) {
    return missingKeyResponse('proposal-ai-polish (chat)', json, isCallerAdmin);
  }
  const openai = createOpenAiClient();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);

  try {
    const response = await openai.responses.create(
      {
        model: OPENAI_MODEL,
        input: [
          { role: 'system', content: CHAT_SYSTEM_PROMPT },
          { role: 'user', content: buildChatUserPrompt(message, targets, history, context) }
        ],
        text: {
          format: {
            type: 'json_schema',
            name: 'proposal_ai_polish_chat',
            schema: buildChatResponseSchema(targetKeys),
            strict: true
          }
        }
      },
      { signal: controller.signal }
    );

    clearTimeout(timeoutId);

    const raw = response.output_text;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.error('proposal-ai-polish (chat): respuesta de OpenAI no es JSON válido');
      return json({ success: false, error: 'malformed_ai_response' }, 502);
    }

    const result = normalizeChatResult(parsed, targetKeys);
    if (!result) {
      console.error('proposal-ai-polish (chat): JSON de OpenAI no tiene la forma esperada');
      return json({ success: false, error: 'malformed_ai_response' }, 502);
    }

    return json(
      {
        success: true,
        result: {
          reply: result.reply,
          actions: result.actions,
          followUp: result.followUp.trim() || null
        }
      },
      200
    );
  } catch (error) {
    clearTimeout(timeoutId);

    if (controller.signal.aborted) {
      return json({ success: false, error: 'ai_timeout' }, 504);
    }

    return openAiFailureResponse('proposal-ai-polish (chat)', error, json, isCallerAdmin);
  }
}

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);

  // Preflight se responde antes que cualquier otra cosa, sin tocar auth ni DB.
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }

  const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

  if (req.method !== 'POST') {
    return json({ success: false, error: 'method_not_allowed' }, 405);
  }

  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return json({ success: false, error: 'unauthorized' }, 401);
  }
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    return json({ success: false, error: 'unauthorized' }, 401);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;

  // callerClient corre con la sesión real del usuario (anon key + su JWT) —
  // se usa solo para confirmar quién es y para invocar can_manage_proposals()
  // en su propio contexto. Esta función nunca necesita la service role: no
  // lee ni escribe ninguna tabla, solo llama a OpenAI.
  const callerClient = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: `Bearer ${token}` } }
  });

  const { data: userData, error: userError } = await callerClient.auth.getUser(token);
  if (userError || !userData.user) {
    return json({ success: false, error: 'unauthorized' }, 401);
  }

  const { data: canManage, error: canManageError } = await callerClient.rpc('can_manage_proposals');
  if (canManageError || canManage !== true) {
    return json({ success: false, error: 'forbidden' }, 403);
  }

  // Rol administrativo real: profiles.role vía app_user_role() (0001_auth.sql),
  // con la sesión del que llama. Ante cualquier error se responde como a una
  // no administradora, así el detalle de configuración nunca se filtra.
  const isCallerAdmin: AdminCheck = async () => {
    const { data, error } = await callerClient.rpc('app_user_role');
    return !error && data === 'admin';
  };

  const body = (await req.json().catch(() => null)) as RequestBody | ChatRequestBody | null;

  if (isChatBody(body)) {
    return handleChatMode(body, json, isCallerAdmin);
  }
  const legacyBody = body as RequestBody | null;

  if (!isOperation(legacyBody?.operation)) {
    return json({ success: false, error: 'invalid_operation' }, 400);
  }
  const operation = legacyBody!.operation as AiOperation;

  const text = typeof legacyBody?.text === 'string' ? legacyBody.text.trim() : '';
  if (!text) {
    return json({ success: false, error: 'empty_text' }, 400);
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return json({ success: false, error: 'text_too_long' }, 400);
  }

  const context = {
    destination: typeof legacyBody?.context?.destination === 'string' ? legacyBody.context.destination : undefined,
    section: typeof legacyBody?.context?.section === 'string' ? legacyBody.context.section : undefined
  };

  if (!isOpenAiKeyConfigured()) {
    return missingKeyResponse('proposal-ai-polish', json, isCallerAdmin);
  }
  const openai = createOpenAiClient();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);

  try {
    const response = await openai.responses.create(
      {
        model: OPENAI_MODEL,
        input: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(operation, text, context) }
        ],
        text: {
          format: {
            type: 'json_schema',
            name: 'proposal_ai_polish',
            schema: RESPONSE_SCHEMA,
            strict: true
          }
        }
      },
      { signal: controller.signal }
    );

    clearTimeout(timeoutId);

    const raw = response.output_text;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.error('proposal-ai-polish: respuesta de OpenAI no es JSON válido');
      return json({ success: false, error: 'malformed_ai_response' }, 502);
    }

    if (!isValidAiResult(parsed)) {
      console.error('proposal-ai-polish: JSON de OpenAI no tiene la forma esperada');
      return json({ success: false, error: 'malformed_ai_response' }, 502);
    }

    return json({ success: true, result: { text: parsed.text, alternatives: parsed.alternatives } }, 200);
  } catch (error) {
    clearTimeout(timeoutId);

    if (controller.signal.aborted) {
      return json({ success: false, error: 'ai_timeout' }, 504);
    }

    return openAiFailureResponse('proposal-ai-polish', error, json, isCallerAdmin);
  }
});
