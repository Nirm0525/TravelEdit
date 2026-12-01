import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AiPolishStep } from './ai-polish-step';
import { AuthService } from '../../../../core/services/auth';
import { ProposalAiService } from '../../../../core/services/proposal-ai';
import { ProposalsService } from '../../../../core/services/proposals';

const ADVISOR_MESSAGE = 'El asistente de IA no está disponible en este momento. Por favor, contacta a la administradora.';
const OK_RESULT = { success: true, result: { reply: 'Listo.', actions: [], followUp: null } };

/** Edit Assistant: mensajes de error según rol y reintento manual sin duplicar el turno fallido. */
describe('AiPolishStep — errores del servicio de IA', () => {
  let chat: ReturnType<typeof vi.fn>;

  function mount(isAdmin: boolean): AiPolishStep {
    TestBed.resetTestingModule();
    chat = vi.fn();
    TestBed.configureTestingModule({
      imports: [AiPolishStep],
      providers: [
        { provide: AuthService, useValue: { isAdmin: signal(isAdmin) } },
        { provide: ProposalAiService, useValue: { chat } },
        { provide: ProposalsService, useValue: { getById: async () => null } }
      ]
    });
    const fixture = TestBed.createComponent(AiPolishStep);
    fixture.componentRef.setInput('proposalId', 'p1');
    return fixture.componentInstance;
  }

  async function send(step: AiPolishStep, text: string): Promise<void> {
    step.draftMessage.set(text);
    await step.sendMessage();
  }

  const lastMessage = (step: AiPolishStep) => step.messages().at(-1)!.content;

  it('administradora: un mensaje distinto para cada causa', async () => {
    const step = mount(true);
    const expected: Record<string, string> = {
      ai_quota_exceeded: 'El servicio de IA no tiene créditos disponibles. Revisa el saldo de la cuenta de OpenAI.',
      ai_billing_limit_reached:
        'La cuenta de OpenAI alcanzó el límite de gasto configurado. Revisa los límites de uso en la facturación de OpenAI.',
      ai_billing_inactive: 'La facturación de la cuenta de OpenAI no está activa. Revisa el método de pago y el estado de la cuenta.',
      ai_provider_auth_error: 'La clave de OpenAI no está configurada o no es válida. Revisa OPENAI_API_KEY en Supabase.',
      rate_limited: 'Se alcanzó el límite temporal de solicitudes. Espera un momento antes de volver a intentarlo.'
    };
    for (const [code, message] of Object.entries(expected)) {
      chat.mockResolvedValueOnce({ success: false, error: code });
      await send(step, 'Mejora la bienvenida');
      expect(lastMessage(step), code).toBe(message);
    }
    expect(new Set(Object.values(expected)).size).toBe(Object.keys(expected).length);
  });

  it('asesora: solo el mensaje genérico, aunque llegara un código de configuración', async () => {
    const step = mount(false);
    for (const code of [
      'ai_unavailable',
      'ai_quota_exceeded',
      'ai_billing_limit_reached',
      'ai_billing_inactive',
      'ai_provider_auth_error',
      'rate_limited'
    ]) {
      chat.mockResolvedValueOnce({ success: false, error: code });
      await send(step, 'Mejora la bienvenida');
      expect(lastMessage(step), code).toBe(ADVISOR_MESSAGE);
    }
  });

  it('red y timeout conservan sus mensajes sin detalles internos', async () => {
    const step = mount(false);
    chat.mockResolvedValueOnce({ success: false, error: 'ai_timeout' });
    await send(step, 'Hola');
    expect(lastMessage(step)).toBe('La IA tardó demasiado en responder. Intenta de nuevo.');

    chat.mockRejectedValueOnce(new Error('fetch failed: secret detail'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await send(step, 'Hola');
    expect(lastMessage(step)).toBe('No se pudo conectar con el servicio de AI. Inténtalo nuevamente.');
  });

  it('tras un error conserva el borrador y el reintento no duplica el mensaje ni lo envía como historial', async () => {
    const step = mount(true);
    const welcome = step.messages()[0];

    chat.mockResolvedValueOnce({ success: false, error: 'ai_quota_exceeded' });
    await send(step, 'Mejora la bienvenida');

    expect(step.draftMessage()).toBe('Mejora la bienvenida');
    expect(step.messages().filter((m) => m.role === 'user')).toHaveLength(0);
    expect(step.messages()).toHaveLength(2);
    expect(chat).toHaveBeenCalledTimes(1); // sin reintento automático

    chat.mockResolvedValueOnce(OK_RESULT);
    await step.sendMessage(); // reintento manual con el borrador conservado

    expect(chat).toHaveBeenCalledTimes(2);
    const retry = chat.mock.calls[1][0];
    expect(retry.message).toBe('Mejora la bienvenida');
    expect(retry.history).toEqual([{ role: 'assistant', content: welcome.content }]);

    expect(step.messages().map((m) => [m.role, m.content])).toEqual([
      ['assistant', welcome.content],
      ['user', 'Mejora la bienvenida'],
      ['assistant', 'Listo.']
    ]);
    expect(step.draftMessage()).toBe('');
  });

  it('un fallo de conexión también devuelve el mensaje al borrador sin dejarlo en la conversación', async () => {
    const step = mount(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    chat.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await send(step, 'Hazlo más corto');

    expect(step.draftMessage()).toBe('Hazlo más corto');
    expect(step.messages().some((m) => m.role === 'user')).toBe(false);

    chat.mockResolvedValueOnce(OK_RESULT);
    await step.sendMessage();
    expect(chat.mock.calls[1][0].history.some((h: { content: string }) => h.content.includes('No se pudo conectar'))).toBe(false);
    expect(step.messages().filter((m) => m.content === 'Hazlo más corto')).toHaveLength(1);
  });
});
