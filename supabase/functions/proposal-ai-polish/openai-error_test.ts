import { assertEquals } from 'jsr:@std/assert@1';
import { classifyOpenAiError, describeOpenAiError, HTTP_STATUS_FOR, publicFailureCode } from './openai-error.ts';

/** Imita el APIError de npm:openai@4: headers planos, e.message con el status antepuesto. */
function apiError(
  status: number | undefined,
  body: { message?: string; code?: string; type?: string; param?: string } | null,
  headers: Record<string, string> = {},
  name = 'RateLimitError'
) {
  return {
    name,
    status,
    headers,
    error: body,
    code: body?.code,
    type: body?.type,
    param: body?.param,
    message: `${status ?? ''} ${body?.message ?? ''}`.trim(),
    request_id: headers['x-request-id']
  };
}

Deno.test('429 insufficient_quota → ai_quota_exceeded (no se arregla esperando)', () => {
  const error = apiError(429, {
    message: 'You exceeded your current quota, please check your plan and billing details.',
    code: 'insufficient_quota',
    type: 'insufficient_quota'
  });
  assertEquals(classifyOpenAiError(error), 'ai_quota_exceeded');
  assertEquals(HTTP_STATUS_FOR.ai_quota_exceeded, 503);
});

Deno.test('429 rate_limit_exceeded → rate_limited', () => {
  const error = apiError(429, {
    message: 'Rate limit reached for gpt-4o-mini on requests per min (RPM): Limit 3, Used 3, Requested 1.',
    code: 'rate_limit_exceeded',
    type: 'requests'
  });
  assertEquals(classifyOpenAiError(error), 'rate_limited');
  assertEquals(HTTP_STATUS_FOR.rate_limited, 429);
});

Deno.test('429 sin code conocido se trata como límite temporal', () => {
  assertEquals(classifyOpenAiError(apiError(429, null)), 'rate_limited');
});

Deno.test('el log trae code, type, mensaje original, request ID y rate limits', () => {
  const error = apiError(
    429,
    { message: 'You exceeded your current quota.', code: 'insufficient_quota', type: 'insufficient_quota' },
    {
      'x-request-id': 'req_abc123',
      'openai-organization': 'org-test',
      'x-ratelimit-remaining-requests': '0',
      'retry-after': '20',
      'set-cookie': 'secret-cookie'
    }
  );
  assertEquals(describeOpenAiError(error), {
    name: 'RateLimitError',
    status: 429,
    code: 'insufficient_quota',
    type: 'insufficient_quota',
    param: null,
    message: 'You exceeded your current quota.',
    requestId: 'req_abc123',
    organization: 'org-test',
    project: null,
    rateLimit: { 'retry-after': '20', 'x-ratelimit-remaining-requests': '0' }
  });
});

Deno.test('acepta un Headers real (SDK v5)', () => {
  const error = { status: 429, headers: new Headers({ 'X-Request-Id': 'req_v5' }), error: { code: 'rate_limit_exceeded' } };
  assertEquals(describeOpenAiError(error).requestId, 'req_v5');
});

Deno.test('el mensaje nunca incluye claves ni tokens', () => {
  const error = apiError(
    401,
    { message: 'Incorrect API key provided: sk-proj-AbC123****wxyz. Header Bearer eyJhbGciOi.x.y', code: 'invalid_api_key' },
    {},
    'AuthenticationError'
  );
  const log = JSON.stringify(describeOpenAiError(error));
  assertEquals(log.includes('AbC123'), false);
  assertEquals(log.includes('eyJhbGciOi'), false);
  assertEquals(classifyOpenAiError(error), 'ai_provider_auth_error');
});

Deno.test('en errores 400 no se loguea el mensaje (puede citar texto de la propuesta)', () => {
  const error = apiError(
    400,
    { message: "Invalid value: 'Viaje privado a Roma para la familia…'", code: 'invalid_value', param: 'input' },
    {},
    'BadRequestError'
  );
  const log = describeOpenAiError(error);
  assertEquals(log.message, null);
  assertEquals(log.code, 'invalid_value');
  assertEquals(log.param, 'input');
});

Deno.test('mensajes largos se truncan', () => {
  const log = describeOpenAiError(apiError(500, { message: 'x'.repeat(1000) }, {}, 'InternalServerError'));
  assertEquals(log.message!.length, 301);
});

Deno.test('clasificación del resto de fallos', () => {
  assertEquals(classifyOpenAiError(apiError(503, null, {}, 'InternalServerError')), 'ai_provider_unavailable');
  assertEquals(classifyOpenAiError({ name: 'APIConnectionError', message: 'Connection error.' }), 'network_failure');
  assertEquals(classifyOpenAiError(new TypeError('fetch failed')), 'network_failure');
  assertEquals(classifyOpenAiError(apiError(400, null, {}, 'BadRequestError')), 'unexpected_error');
  assertEquals(classifyOpenAiError(null), 'unexpected_error');
});

Deno.test('credit_balance_exhausted (código real recibido) → ai_quota_exceeded', () => {
  const error = apiError(429, {
    message: 'Your credit balance is too low.',
    code: 'credit_balance_exhausted',
    type: 'insufficient_quota'
  });
  assertEquals(classifyOpenAiError(error), 'ai_quota_exceeded');
  // También con solo el code, sin type.
  assertEquals(classifyOpenAiError(apiError(429, { code: 'credit_balance_exhausted' })), 'ai_quota_exceeded');
});

Deno.test('type insufficient_quota con un code no reconocido → ai_quota_exceeded', () => {
  assertEquals(classifyOpenAiError(apiError(429, { code: 'otro_codigo', type: 'insufficient_quota' })), 'ai_quota_exceeded');
});

Deno.test('crédito agotado, límite de facturación y facturación inactiva son causas distintas', () => {
  assertEquals(classifyOpenAiError(apiError(429, { code: 'billing_hard_limit_reached' })), 'ai_billing_limit_reached');
  assertEquals(classifyOpenAiError(apiError(400, { code: 'billing_hard_limit_reached' }, {}, 'BadRequestError')), 'ai_billing_limit_reached');
  assertEquals(classifyOpenAiError(apiError(429, { code: 'billing_not_active', type: 'billing_not_active' })), 'ai_billing_inactive');
  // El code manda sobre el type cuando los dos son de facturación.
  assertEquals(
    classifyOpenAiError(apiError(429, { code: 'billing_not_active', type: 'insufficient_quota' })),
    'ai_billing_inactive'
  );
  for (const code of ['ai_billing_limit_reached', 'ai_billing_inactive'] as const) {
    assertEquals(HTTP_STATUS_FOR[code], 503);
  }
});

Deno.test('crédito agotado se distingue de clave inválida', () => {
  assertEquals(
    classifyOpenAiError(apiError(401, { code: 'invalid_api_key', type: 'invalid_request_error' }, {}, 'AuthenticationError')),
    'ai_provider_auth_error'
  );
});

Deno.test('un 403 sin invalid_api_key no se atribuye a la clave', () => {
  const error = apiError(403, { code: 'unsupported_country_region_territory' }, {}, 'PermissionDeniedError');
  assertEquals(classifyOpenAiError(error), 'ai_provider_unavailable');
});

Deno.test('la administradora recibe el motivo; el resto del staff solo ai_unavailable', () => {
  for (const code of [
    'ai_quota_exceeded',
    'ai_billing_limit_reached',
    'ai_billing_inactive',
    'ai_provider_auth_error',
    'rate_limited'
  ] as const) {
    assertEquals(publicFailureCode(code, true), code);
    assertEquals(publicFailureCode(code, false), 'ai_unavailable');
  }
  assertEquals(HTTP_STATUS_FOR.ai_unavailable, 503);
});

Deno.test('los fallos que no son de configuración no cambian según el rol', () => {
  for (const code of ['ai_provider_unavailable', 'network_failure', 'unexpected_error'] as const) {
    assertEquals(publicFailureCode(code, true), code);
    assertEquals(publicFailureCode(code, false), code);
  }
});
