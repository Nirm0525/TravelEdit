// Diagnóstico seguro de errores de OpenAI para proposal-ai-polish.
//
// Tres responsabilidades, todas puras (sin red, sin Deno.env):
//   - describeOpenAiError(): qué se loguea server-side. Incluye lo que hace
//     falta para saber la causa exacta de un fallo (status, error.code,
//     error.type, mensaje del proveedor, request ID, cabeceras de rate limit)
//     y NUNCA la API key, el header Authorization ni texto de la propuesta.
//   - classifyOpenAiError(): el código estable del fallo. Distingue cuota o
//     crédito agotado (insufficient_quota: no se arregla esperando) de límite
//     temporal (rate_limit_exceeded: se arregla esperando), y ambos de una
//     clave rechazada (401). Nunca deduce "clave vencida": OpenAI no lo dice.
//   - publicFailureCode(): qué código recibe el navegador según el rol. El
//     detalle de configuración (crédito, clave, límite) es solo para la
//     administradora; el resto del staff recibe 'ai_unavailable'.
//
// Funciona con el APIError del SDK npm:openai@4 (headers como objeto plano)
// y con un Headers real, por si el SDK se actualiza.

export type OpenAiFailureCode =
  | 'ai_quota_exceeded'
  | 'ai_billing_limit_reached'
  | 'ai_billing_inactive'
  | 'ai_unavailable'
  | 'rate_limited'
  | 'ai_provider_auth_error'
  | 'ai_provider_unavailable'
  | 'network_failure'
  | 'unexpected_error';

export interface OpenAiErrorLog {
  name: string | null;
  status: number | null;
  code: string | null;
  type: string | null;
  param: string | null;
  /** Mensaje del proveedor, saneado y truncado. null cuando el status puede
   *  hacer que OpenAI cite el input (400/413/422): ahí basta con code/param. */
  message: string | null;
  requestId: string | null;
  organization: string | null;
  project: string | null;
  rateLimit: Record<string, string> | null;
}

const MAX_MESSAGE_LENGTH = 300;

// Errores de validación del request: el mensaje de OpenAI puede citar
// valores del input, que aquí es texto de la propuesta.
const STATUSES_THAT_MAY_ECHO_INPUT = new Set([400, 413, 422]);

const RATE_LIMIT_HEADERS = [
  'retry-after',
  'x-ratelimit-limit-requests',
  'x-ratelimit-remaining-requests',
  'x-ratelimit-reset-requests',
  'x-ratelimit-limit-tokens',
  'x-ratelimit-remaining-tokens',
  'x-ratelimit-reset-tokens'
];

type HeaderSource = Headers | Record<string, string | null | undefined> | null | undefined;

interface ErrorLike {
  name?: unknown;
  status?: unknown;
  code?: unknown;
  type?: unknown;
  param?: unknown;
  message?: unknown;
  request_id?: unknown;
  headers?: HeaderSource;
  error?: { message?: unknown; code?: unknown; type?: unknown; param?: unknown } | null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function header(headers: HeaderSource, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') {
    return str((headers as Headers).get(name));
  }
  const record = headers as Record<string, string | null | undefined>;
  const key = Object.keys(record).find((k) => k.toLowerCase() === name);
  return key ? str(record[key]) : null;
}

/** Quita cualquier cosa con forma de credencial y limita el largo. */
export function sanitizeProviderMessage(message: string): string {
  const redacted = message
    .replace(/\bsk-[A-Za-z0-9_\-*]+/g, 'sk-[redacted]')
    .replace(/Bearer\s+[^\s"',]+/gi, 'Bearer [redacted]');
  return redacted.length > MAX_MESSAGE_LENGTH ? `${redacted.slice(0, MAX_MESSAGE_LENGTH)}…` : redacted;
}

export function describeOpenAiError(error: unknown): OpenAiErrorLog {
  const e = (error && typeof error === 'object' ? error : {}) as ErrorLike;
  const status = typeof e.status === 'number' ? e.status : null;
  const body = e.error && typeof e.error === 'object' ? e.error : null;

  // El SDK antepone el status a e.message ("429 You exceeded…"); el mensaje
  // original del proveedor está en e.error.message.
  const rawMessage = str(body?.message) ?? str(e.message);
  const message =
    rawMessage && !(status !== null && STATUSES_THAT_MAY_ECHO_INPUT.has(status))
      ? sanitizeProviderMessage(rawMessage)
      : null;

  const rateLimit: Record<string, string> = {};
  for (const name of RATE_LIMIT_HEADERS) {
    const value = header(e.headers, name);
    if (value !== null) rateLimit[name] = value;
  }

  return {
    name: str(e.name),
    status,
    code: str(e.code) ?? str(body?.code),
    type: str(e.type) ?? str(body?.type),
    param: str(e.param) ?? str(body?.param),
    message,
    requestId: str(e.request_id) ?? header(e.headers, 'x-request-id'),
    organization: header(e.headers, 'openai-organization'),
    project: header(e.headers, 'openai-project'),
    rateLimit: Object.keys(rateLimit).length > 0 ? rateLimit : null
  };
}

// Códigos de OpenAI que indican falta de crédito/facturación: esperar o
// cambiar la clave no lo resuelve.
// Cada causa se reporta por separado porque se resuelve en un lugar distinto
// de la cuenta de OpenAI: saldo, límite de gasto o estado de facturación.
const BILLING_FAILURES: Record<string, OpenAiFailureCode> = {
  credit_balance_exhausted: 'ai_quota_exceeded',
  insufficient_quota: 'ai_quota_exceeded',
  billing_hard_limit_reached: 'ai_billing_limit_reached',
  billing_not_active: 'ai_billing_inactive'
};

function billingFailure(value: string | null): OpenAiFailureCode | null {
  return value !== null && Object.hasOwn(BILLING_FAILURES, value) ? BILLING_FAILURES[value] : null;
}

export function classifyOpenAiError(error: unknown): OpenAiFailureCode {
  const info = describeOpenAiError(error);

  // OpenAI usa 429 tanto para falta de crédito/facturación como para límite
  // temporal; solo code/type los distinguen. El code es más específico que el
  // type (p. ej. code credit_balance_exhausted con type insufficient_quota),
  // así que se mira primero.
  const billing = billingFailure(info.code) ?? billingFailure(info.type);
  if (billing !== null) {
    return billing;
  }
  if (info.status === 429) {
    return 'rate_limited';
  }
  // 401 = OpenAI rechazó la clave (inválida o revocada). Un 403 sin
  // invalid_api_key suele ser región o acceso al modelo, no la clave: no se
  // afirma lo que no está demostrado y se trata como proveedor no disponible.
  if (info.status === 401 || info.code === 'invalid_api_key') {
    return 'ai_provider_auth_error';
  }
  if (info.status === 403) {
    return 'ai_provider_unavailable';
  }
  if (info.status !== null && info.status >= 500) {
    return 'ai_provider_unavailable';
  }
  // El SDK envuelve los fallos de fetch en APIConnectionError (sin status);
  // TypeError cubre un fetch crudo.
  if (info.status === null && (info.name === 'APIConnectionError' || error instanceof TypeError)) {
    return 'network_failure';
  }
  return 'unexpected_error';
}

/** Fallos de configuración de la cuenta de IA cuyo detalle solo ve la administradora. */
const ADMIN_ONLY_CODES = new Set<OpenAiFailureCode>([
  'ai_quota_exceeded',
  'ai_billing_limit_reached',
  'ai_billing_inactive',
  'ai_provider_auth_error',
  'rate_limited'
]);

/**
 * Código que se devuelve al navegador según el rol real del que llama
 * (profiles.role vía app_user_role()). Si no se pudo confirmar que es
 * administradora, se trata como no administradora: el detalle nunca sale
 * por defecto.
 */
export function publicFailureCode(code: OpenAiFailureCode, isAdmin: boolean): OpenAiFailureCode {
  return !isAdmin && ADMIN_ONLY_CODES.has(code) ? 'ai_unavailable' : code;
}

export const HTTP_STATUS_FOR: Record<OpenAiFailureCode, number> = {
  ai_quota_exceeded: 503,
  ai_billing_limit_reached: 503,
  ai_billing_inactive: 503,
  ai_unavailable: 503,
  rate_limited: 429,
  ai_provider_auth_error: 502,
  ai_provider_unavailable: 502,
  network_failure: 502,
  unexpected_error: 500
};
