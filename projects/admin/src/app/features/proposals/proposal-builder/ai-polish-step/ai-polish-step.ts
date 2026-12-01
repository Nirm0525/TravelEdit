import { Component, ElementRef, OnInit, inject, input, output, signal, viewChild } from '@angular/core';
import { ProposalsService } from '../../../../core/services/proposals';
import { ProposalAiService, AiChatTurn } from '../../../../core/services/proposal-ai';
import { AuthService } from '../../../../core/services/auth';
import {
  Proposal,
  ProposalContent,
  ProposalDay,
  ProposalServiceItem,
  ProposalTravelTip,
  createTravelTip,
  defaultWelcomeText
} from '../../../../core/models/proposal.model';

type AiTargetKind =
  | 'cover_title'
  | 'cover_subtitle'
  | 'welcome'
  | 'intro'
  | 'day_title'
  | 'day_description'
  | 'service_description'
  | 'terms'
  | 'travel_tips'
  | 'tip_body'
  | 'custom';

interface AiTargetOption {
  key: string;
  kind: AiTargetKind;
  label: string;
  dayId?: string;
  serviceId?: string;
  groupId?: string;
  tipId?: string;
}

interface ChatAction {
  targetKey: string;
  targetLabel: string;
  isTermsTarget: boolean;
  suggestions: string[];
  appliedSuggestionIndex: number | null;
  /** true cuando las sugerencias NO son alternativas sino piezas distintas que
   *  se suman (consejos de viaje de varios tipos): cada una se puede agregar
   *  por separado o todas a la vez. */
  complementary: boolean;
  /** Índices ya agregados — solo se usa si complementary. */
  appliedIndexes: number[];
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Una entrada por campo distinto que el turno resolvió — reemplaza el
   *  `suggestions`/`isTermsTarget`/`appliedIndex` singulares de antes, que
   *  solo podían representar UN campo por turno. */
  actions?: ChatAction[];
  followUp?: string | null;
  /** Día mencionado por número que todavía no existe en el itinerario — se
   *  detecta localmente (nunca se le pregunta a OpenAI si un día existe,
   *  Angular ya tiene esa verdad) y corta antes de llamar a la IA. */
  dayNotFound?: number;
  /** Aviso de un fallo del servicio: se muestra, pero nunca viaja a OpenAI
   *  como historial y se retira al reintentar. */
  isError?: boolean;
}

/** HTML -> texto plano, para mandar intro/terms (TipTap) a OpenAI. Esta fase
 *  no hace edición AI "rich-text-aware" — al aplicar, el texto plano vuelve
 *  a envolverse en <p> por párrafo (ver wrapAsHtml). Simplificación
 *  documentada a propósito, no un descuido. */
function htmlToPlainText(html: string): string {
  return html
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/** Tipo de consejo a partir de la palabra con que empieza el título
 *  ("Propinas", "Clima"…) — así lo que genera la IA llega ya clasificado. */
function categoryFromTitle(title: string): string {
  const t = title.toLowerCase();
  if (/restaurante|gastronom|comida|cena|comer/.test(t)) return 'restaurants';
  if (/transporte|taxi|metro|tren|conducir|movilidad/.test(t)) return 'transport';
  if (/clima|tiempo|equipaje|empacar|temperatura|ropa|vestimenta/.test(t)) return 'weather';
  if (/costumbre|etiqueta|propina|cultura|saludo|horario/.test(t)) return 'customs';
  if (/seguridad|salud|emergencia/.test(t)) return 'safety';
  if (/pago|moneda|dinero|compra|efectivo|tarjeta/.test(t)) return 'payments';
  return '';
}

/** "Título: detalle" por línea → consejos nuevos. Ignora viñetas/numeración
 *  y los títulos que el destino ya tiene, para que aplicar dos veces la misma
 *  sugerencia no duplique nada. */
function parseSuggestedTips(text: string, existing: ProposalTravelTip[]): ProposalTravelTip[] {
  const known = new Set(existing.map((t) => t.title.trim().toLowerCase()));
  const tips: ProposalTravelTip[] = [];
  for (const raw of text.split(/\n+/)) {
    const line = raw.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, '').trim();
    if (!line) {
      continue;
    }
    const separator = line.indexOf(':');
    const title = (separator > 0 ? line.slice(0, separator) : line).trim();
    const body = separator > 0 ? line.slice(separator + 1).trim() : '';
    if (!title || known.has(title.toLowerCase())) {
      continue;
    }
    known.add(title.toLowerCase());
    tips.push({ ...createTravelTip(), title, body, category: categoryFromTitle(title) });
  }
  return tips;
}

function plainTextToHtml(text: string): string {
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${line}</p>`)
    .join('');
}

@Component({
  selector: 'app-ai-polish-step',
  templateUrl: './ai-polish-step.html',
  styleUrl: './ai-polish-step.css'
})
export class AiPolishStep implements OnInit {
  private readonly proposalsService = inject(ProposalsService);
  private readonly proposalAi = inject(ProposalAiService);
  private readonly auth = inject(AuthService);
  private readonly scrollAnchor = viewChild<ElementRef<HTMLElement>>('scrollAnchor');

  readonly proposalId = input.required<string>();
  /** Target key (ver buildTargetOptions) que un botón ✨ contextual de otro
   *  paso quiere sugerir como punto de partida — nunca dispara la llamada a
   *  OpenAI sola, solo precompleta el mensaje para que el agente lo revise
   *  y lo envíe. */
  readonly presetTargetKey = input<string | null>(null);
  readonly saved = output<void>();
  /** El paso no tiene navegación propia entre tabs — el shell (proposal-
   *  builder.ts) es quien sabe cómo cambiar a la pestaña Itinerario, igual
   *  que ya hace con activateAssistant() en sentido inverso. */
  readonly goToItinerary = output<void>();

  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);

  readonly targetOptions = signal<AiTargetOption[]>([]);
  readonly messages = signal<ChatMessage[]>([
    {
      role: 'assistant',
      content: '¿En qué quieres trabajar? Puedes pedirme que mejore textos, genere alternativas o revise la propuesta.'
    }
  ]);
  readonly draftMessage = signal('');
  readonly sending = signal(false);
  readonly applyingKey = signal<string | null>(null);
  /** Índice del mensaje cuyo "Aplicar todos" está en curso — separado de
   *  applyingKey (que marca la sugerencia individual en curso dentro del
   *  mismo loop secuencial) para que ambos indicadores de UI tengan sentido
   *  a la vez. */
  readonly applyingAllIndex = signal<number | null>(null);
  readonly applyError = signal<string | null>(null);
  readonly appliedFlash = signal(false);

  private proposal: Proposal | null = null;
  private content: ProposalContent | null = null;
  private destinationText: string | null = null;

  private saveChain: Promise<void> = Promise.resolve();

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const proposal = await this.proposalsService.getById(this.proposalId());
      if (!proposal) {
        this.loadError.set('No se encontró la propuesta.');
        return;
      }
      this.proposal = proposal;
      this.content = proposal.content;
      this.destinationText = proposal.destinationText;
      this.targetOptions.set(this.buildTargetOptions(proposal.content));

      const preset = this.presetTargetKey();
      const presetTarget = preset ? this.targetOptions().find((t) => t.key === preset) : null;
      if (presetTarget) {
        const destination = proposal.content.travelTips.find((g) => g.id === presetTarget.groupId)?.destination.trim();
        this.draftMessage.set(
          presetTarget.kind === 'travel_tips'
            ? `Sugiere consejos de viaje prácticos para ${destination || 'este destino'}: costumbres, propinas, clima, transporte y vestimenta.`
            : presetTarget.kind === 'welcome'
            ? `Mejora el mensaje de bienvenida dirigido a ${proposal.clientName || 'el cliente'}, con tono cálido y de lujo. Conserva su nombre.`
            : `Mejora ${this.lowerFirst(presetTarget.label)}.`
        );
      }
    } catch (error) {
      console.error('No se pudo cargar la propuesta para AI Polish.', error);
      this.loadError.set('No se pudo cargar la propuesta. Inténtalo nuevamente.');
    } finally {
      this.loading.set(false);
    }
  }

  private lowerFirst(text: string): string {
    return text.length > 0 ? text.charAt(0).toLowerCase() + text.slice(1) : text;
  }

  private buildTargetOptions(content: ProposalContent): AiTargetOption[] {
    const options: AiTargetOption[] = [
      { key: 'cover_title', kind: 'cover_title', label: 'Título de portada' },
      { key: 'cover_subtitle', kind: 'cover_subtitle', label: 'Subtítulo de portada' },
      { key: 'welcome', kind: 'welcome', label: 'Mensaje de bienvenida' },
      { key: 'intro', kind: 'intro', label: 'Introducción' }
    ];

    for (const day of content.days) {
      options.push({ key: `day_title:${day.id}`, kind: 'day_title', label: `Día ${day.dayNumber}: título`, dayId: day.id });
      options.push({
        key: `day_description:${day.id}`,
        kind: 'day_description',
        label: `Día ${day.dayNumber}: descripción`,
        dayId: day.id
      });
      for (const service of day.services) {
        options.push({
          key: `service_description:${day.id}:${service.id}`,
          kind: 'service_description',
          label: `Día ${day.dayNumber} · ${service.title || 'Servicio'}: descripción`,
          dayId: day.id,
          serviceId: service.id
        });
      }
    }

    for (const group of content.travelTips) {
      const destination = group.destination.trim() || 'destino sin nombre';
      options.push({
        key: `travel_tips:${group.id}`,
        kind: 'travel_tips',
        label: `Consejos de viaje — ${destination}`,
        groupId: group.id
      });
      for (const tip of group.tips) {
        options.push({
          key: `tip:${group.id}:${tip.id}`,
          kind: 'tip_body',
          label: `Consejo (${destination}): ${tip.title.trim() || 'sin título'}`,
          groupId: group.id,
          tipId: tip.id
        });
      }
    }

    options.push({ key: 'terms', kind: 'terms', label: 'Términos y condiciones' });
    return options;
  }

  private findTarget(key: string): AiTargetOption | null {
    return this.targetOptions().find((t) => t.key === key) ?? null;
  }

  private findDay(dayId: string): ProposalDay | null {
    return this.content?.days.find((d) => d.id === dayId) ?? null;
  }

  private findService(dayId: string, serviceId: string): ProposalServiceItem | null {
    return this.findDay(dayId)?.services.find((s) => s.id === serviceId) ?? null;
  }

  private readCurrentText(target: AiTargetOption): string {
    if (!this.content) {
      return '';
    }
    switch (target.kind) {
      case 'cover_title':
        return this.content.cover.title;
      case 'cover_subtitle':
        return this.content.cover.subtitle;
      case 'welcome':
        // Con el campo vacío se le da al asistente el borrador con el nombre
        // del cliente como base — si no, no tendría texto sobre el cual
        // trabajar (solo reescribe lo que ya existe, nunca inventa).
        return htmlToPlainText(this.content.welcome.body) || defaultWelcomeText(this.proposal?.clientName ?? '', this.proposal?.kind);
      case 'intro':
        return htmlToPlainText(this.content.intro.body);
      case 'day_title':
        return this.findDay(target.dayId!)?.title ?? '';
      case 'day_description':
        return this.findDay(target.dayId!)?.description ?? '';
      case 'service_description':
        return this.findService(target.dayId!, target.serviceId!)?.description ?? '';
      case 'terms':
        return htmlToPlainText(this.content.terms.body);
      case 'travel_tips':
        // Los consejos que ya existen, para que la IA no los repita.
        return (this.content.travelTips.find((g) => g.id === target.groupId)?.tips ?? [])
          .map((tip) => `${tip.title}: ${tip.body}`)
          .join('\n');
      case 'tip_body':
        return (
          this.content.travelTips.find((g) => g.id === target.groupId)?.tips.find((t) => t.id === target.tipId)?.body ?? ''
        );
      case 'custom':
        return '';
    }
  }

  onDraftInput(event: Event): void {
    this.draftMessage.set((event.target as HTMLTextAreaElement).value);
  }

  onDraftKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.sendMessage();
    }
  }

  private scrollToBottom(): void {
    setTimeout(() => this.scrollAnchor()?.nativeElement.scrollIntoView({ behavior: 'smooth', block: 'end' }), 50);
  }

  /** Nunca se le pregunta a OpenAI si un día existe — Angular ya tiene esa
   *  verdad estructural (content.days). Si el mensaje menciona un número de
   *  día por su nombre y ese día no existe todavía, se corta ANTES de
   *  llamar a la IA: ni inventa la estructura ni confunde ese pedido con
   *  otro día real. Solo dispara con una mención explícita ("día 5"/"day
   *  5") — referencias vagas ("ese día", "el segundo") siguen su curso
   *  normal hacia la IA, que puede resolverlas con el historial. */
  private detectMissingDayNumber(message: string): number | null {
    const existing = new Set((this.content?.days ?? []).map((d) => d.dayNumber));
    const regex = /\b(?:d[ií]a|day)\s+(\d{1,2})\b/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(message)) !== null) {
      const mentioned = Number(match[1]);
      if (!existing.has(mentioned)) {
        return mentioned;
      }
    }
    return null;
  }

  /** El historial que se manda a la IA incluye, para cada turno donde el
   *  agente ya aplicó una sugerencia, una nota explícita de qué se aplicó —
   *  así "ahora hazla más corta" en el turno siguiente se resuelve contra el
   *  texto YA aplicado, no contra el original que la IA propuso antes (ver
   *  sección 18 de la spec). Esta nota solo viaja a OpenAI, nunca se
   *  renderiza como un mensaje nuevo en el transcript (el "✓ Aplicado" en la
   *  tarjeta ya comunica eso visualmente). */
  private toHistoryContent(message: ChatMessage): string {
    const applied = (message.actions ?? []).filter((a) => a.appliedSuggestionIndex !== null);
    if (applied.length === 0) {
      return message.content;
    }
    const notes = applied.map(
      (a) => `[Aplicado: "${a.targetLabel}" → "${a.suggestions[a.appliedSuggestionIndex!]}"]`
    );
    return [message.content, ...notes].join('\n');
  }

  async sendMessage(): Promise<void> {
    const text = this.draftMessage().trim();
    if (!text || this.sending()) {
      return;
    }

    // El aviso de un fallo anterior ya cumplió su función: se retira al
    // reintentar para que no se acumulen avisos en la conversación.
    const userMessage: ChatMessage = { role: 'user', content: text };
    this.messages.update((items) => [...items.filter((m) => !m.isError), userMessage]);
    this.draftMessage.set('');
    this.applyError.set(null);
    this.scrollToBottom();

    const missingDay = this.detectMissingDayNumber(text);
    if (missingDay !== null) {
      this.messages.update((items) => [
        ...items,
        {
          role: 'assistant',
          content: `El Día ${missingDay} todavía no existe. Puedo ayudarte a redactarlo cuando lo agregues al itinerario.`,
          dayNotFound: missingDay
        }
      ]);
      this.scrollToBottom();
      return;
    }

    this.sending.set(true);

    const history: AiChatTurn[] = this.messages()
      .filter((m) => m !== userMessage && !m.isError)
      .map((m) => ({ role: m.role, content: this.toHistoryContent(m) }));

    try {
      const response = await this.proposalAi.chat({
        message: text,
        targets: this.targetOptions().map((t) => ({ key: t.key, label: t.label, currentText: this.readCurrentText(t) })),
        history,
        context: { destination: this.destinationText ?? undefined }
      });

      if (!response.success || !response.result) {
        this.failTurn(userMessage, this.describeError(response.error));
        return;
      }

      const { reply, actions, followUp } = response.result;
      const resolvedActions: ChatAction[] = actions
        .map((a): ChatAction | null => {
          const target = this.findTarget(a.targetKey);
          if (!target) {
            return null;
          }
          return {
            targetKey: target.key,
            targetLabel: target.label,
            isTermsTarget: target.kind === 'terms',
            suggestions: a.suggestions,
            appliedSuggestionIndex: null,
            complementary: target.kind === 'travel_tips',
            appliedIndexes: []
          };
        })
        .filter((a): a is ChatAction => a !== null);

      this.messages.update((items) => [
        ...items,
        {
          role: 'assistant',
          content: reply,
          actions: resolvedActions.length > 0 ? resolvedActions : undefined,
          followUp
        }
      ]);
    } catch (error) {
      console.error('No se pudo conectar con The Edit Assistant.', error);
      this.failTurn(userMessage, 'No se pudo conectar con el servicio de AI. Inténtalo nuevamente.');
    } finally {
      this.sending.set(false);
      this.scrollToBottom();
    }
  }

  /** Un turno fallido no queda en la conversación: el mensaje vuelve al
   *  borrador para reintentarlo a mano (no hay reintento automático) y solo
   *  se muestra el aviso, que nunca se envía a OpenAI. Así, al reenviar, el
   *  mensaje no aparece dos veces ni en pantalla ni en el historial. */
  private failTurn(userMessage: ChatMessage, notice: string): void {
    this.messages.update((items) => [
      ...items.filter((m) => m !== userMessage),
      { role: 'assistant', content: notice, isError: true }
    ]);
    // Si mientras esperaba ya escribió otra cosa, no se le pisa.
    if (!this.draftMessage().trim()) {
      this.draftMessage.set(userMessage.content);
    }
  }

  /** El follow-up es clickeable: precompleta el composer con la pregunta que
   *  la IA misma ofreció como siguiente paso, para que el agente solo tenga
   *  que confirmar con Enter en vez de reescribirla. */
  useFollowUp(text: string): void {
    this.draftMessage.set(text);
  }

  onGoToItinerary(): void {
    this.goToItinerary.emit();
  }

  actionLabelsSummary(actions: ChatAction[]): string {
    return actions.map((a) => a.targetLabel).join(' · ');
  }

  hasPendingAction(actions: ChatAction[]): boolean {
    return actions.some((a) => a.appliedSuggestionIndex === null);
  }

  private describeError(code?: string): string {
    // El servidor ya filtra por rol (las asesoras reciben 'ai_unavailable');
    // esto es una segunda barrera por si llegara un código de configuración.
    const unavailableForAdvisor = 'El asistente de IA no está disponible en este momento. Por favor, contacta a la administradora.';
    const isAdmin = this.auth.isAdmin();
    switch (code) {
      case 'unauthorized':
        return 'Tu sesión expiró. Vuelve a iniciar sesión.';
      case 'forbidden':
        return 'No tienes permiso para usar The Edit Assistant.';
      case 'empty_text':
        return 'Escribe un mensaje antes de enviar.';
      case 'text_too_long':
        return 'El mensaje o la conversación son demasiado largos. Intenta con algo más breve.';
      case 'ai_quota_exceeded':
        // Crédito agotado (insufficient_quota): esperar no lo resuelve.
        return isAdmin
          ? 'El servicio de IA no tiene créditos disponibles. Revisa el saldo de la cuenta de OpenAI.'
          : unavailableForAdvisor;
      case 'ai_billing_limit_reached':
        // billing_hard_limit_reached: tope de gasto configurado, no falta de saldo.
        return isAdmin
          ? 'La cuenta de OpenAI alcanzó el límite de gasto configurado. Revisa los límites de uso en la facturación de OpenAI.'
          : unavailableForAdvisor;
      case 'ai_billing_inactive':
        // billing_not_active: la facturación de la cuenta no está activa.
        return isAdmin
          ? 'La facturación de la cuenta de OpenAI no está activa. Revisa el método de pago y el estado de la cuenta.'
          : unavailableForAdvisor;
      case 'ai_provider_auth_error':
        // OpenAI rechazó la clave (401) o el secret no está configurado.
        return isAdmin
          ? 'La clave de OpenAI no está configurada o no es válida. Revisa OPENAI_API_KEY en Supabase.'
          : unavailableForAdvisor;
      case 'rate_limited':
        // Límite temporal (rate_limit_exceeded): se resuelve esperando.
        return isAdmin
          ? 'Se alcanzó el límite temporal de solicitudes. Espera un momento antes de volver a intentarlo.'
          : unavailableForAdvisor;
      case 'ai_unavailable':
        return unavailableForAdvisor;
      case 'ai_timeout':
        return 'La IA tardó demasiado en responder. Intenta de nuevo.';
      case 'ai_provider_unavailable':
        return 'El servicio de AI no está disponible en este momento.';
      case 'malformed_ai_response':
        return 'La IA devolvió una respuesta inesperada. Intenta de nuevo.';
      default:
        return 'No se pudo generar una respuesta. Inténtalo nuevamente.';
    }
  }

  private enqueueSave(work: () => Promise<void>): Promise<void> {
    const run = this.saveChain.then(work);
    this.saveChain = run.catch(() => undefined);
    return run;
  }

  /** Aplica UNA sugerencia de UNA acción del mensaje. Las escrituras pasan
   *  siempre por enqueueSave (una sola cadena secuencial compartida con
   *  "aplicar todos") para que dos campos nunca se pisen entre sí. */
  async applySuggestion(messageIndex: number, actionIndex: number, suggestionIndex: number): Promise<void> {
    const action = this.messages()[messageIndex]?.actions?.[actionIndex];
    const suggestionText = action?.suggestions[suggestionIndex];
    if (action === undefined || suggestionText === undefined) {
      return;
    }
    const target = this.findTarget(action.targetKey);
    if (!target) {
      return;
    }

    const key = `${messageIndex}:${actionIndex}:${suggestionIndex}`;
    this.applyingKey.set(key);
    this.applyError.set(null);

    await this.enqueueSave(async () => {
      if (!this.content) {
        return;
      }
      const nextContent = this.mutateContent(this.content, target, suggestionText);
      try {
        const updated = await this.proposalsService.updateContent(this.proposalId(), nextContent);
        this.proposal = updated;
        this.content = updated.content;
        this.targetOptions.set(this.buildTargetOptions(updated.content));
        this.messages.update((items) =>
          items.map((m, i) =>
            i === messageIndex
              ? {
                  ...m,
                  actions: (m.actions ?? []).map((a, ai) => {
                    if (ai !== actionIndex) {
                      return a;
                    }
                    if (!a.complementary) {
                      return { ...a, appliedSuggestionIndex: suggestionIndex };
                    }
                    const appliedIndexes = [...new Set([...a.appliedIndexes, suggestionIndex])];
                    // Solo cuenta como "resuelta" cuando se agregó todo.
                    return {
                      ...a,
                      appliedIndexes,
                      appliedSuggestionIndex: appliedIndexes.length === a.suggestions.length ? suggestionIndex : null
                    };
                  })
                }
              : m
          )
        );
        this.appliedFlash.set(true);
        setTimeout(() => this.appliedFlash.set(false), 1800);
        this.saved.emit();
      } catch (error) {
        console.error('No se pudo aplicar la sugerencia.', error);
        this.applyError.set('No se pudo guardar. Inténtalo nuevamente.');
      }
    });

    this.applyingKey.set(null);
  }

  /** "Aplicar todos" (sección 9 de la spec): requiere click explícito del
   *  usuario, nunca se dispara solo. Aplica, EN ORDEN (una escritura a la
   *  vez vía enqueueSave), la primera sugerencia de cada acción que todavía
   *  no fue aplicada — las acciones que el usuario ya resolvió a mano quedan
   *  intactas y no se tocan de nuevo. */
  async applyAllActions(messageIndex: number): Promise<void> {
    const pendingIndexes = (this.messages()[messageIndex]?.actions ?? [])
      .map((a, ai) => (a.appliedSuggestionIndex === null ? ai : null))
      .filter((ai): ai is number => ai !== null);
    if (pendingIndexes.length === 0) {
      return;
    }

    this.applyingAllIndex.set(messageIndex);
    for (const actionIndex of pendingIndexes) {
      const action = this.messages()[messageIndex]?.actions?.[actionIndex];
      if (action?.complementary) {
        await this.applyRemainingSuggestions(messageIndex, actionIndex);
      } else {
        await this.applySuggestion(messageIndex, actionIndex, 0);
      }
    }
    this.applyingAllIndex.set(null);
  }

  /** "Agregar todos" de una acción complementaria: suma, en orden, las
   *  sugerencias que todavía no se agregaron (cada una pasa por la misma cola
   *  de guardado, así que nunca se pisan entre sí). */
  async applyRemainingSuggestions(messageIndex: number, actionIndex: number): Promise<void> {
    const action = this.messages()[messageIndex]?.actions?.[actionIndex];
    if (!action) {
      return;
    }
    for (let si = 0; si < action.suggestions.length; si++) {
      const current = this.messages()[messageIndex]?.actions?.[actionIndex];
      if (current && !current.appliedIndexes.includes(si)) {
        await this.applySuggestion(messageIndex, actionIndex, si);
      }
    }
  }

  pendingSuggestionCount(action: ChatAction): number {
    return action.suggestions.length - action.appliedIndexes.length;
  }

  private mutateContent(content: ProposalContent, target: AiTargetOption, suggestion: string): ProposalContent {
    switch (target.kind) {
      case 'cover_title':
        return { ...content, cover: { ...content.cover, title: suggestion } };
      case 'cover_subtitle':
        return { ...content, cover: { ...content.cover, subtitle: suggestion } };
      case 'welcome':
        return { ...content, welcome: { body: plainTextToHtml(suggestion) } };
      case 'intro':
        return { ...content, intro: { ...content.intro, body: plainTextToHtml(suggestion) } };
      case 'terms':
        return { ...content, terms: { ...content.terms, body: plainTextToHtml(suggestion) } };
      case 'travel_tips':
        return {
          ...content,
          travelTips: content.travelTips.map((g) =>
            g.id === target.groupId ? { ...g, tips: [...g.tips, ...parseSuggestedTips(suggestion, g.tips)] } : g
          )
        };
      case 'tip_body':
        return {
          ...content,
          travelTips: content.travelTips.map((g) =>
            g.id === target.groupId
              ? { ...g, tips: g.tips.map((t) => (t.id === target.tipId ? { ...t, body: suggestion.trim() } : t)) }
              : g
          )
        };
      case 'day_title':
        return { ...content, days: content.days.map((d) => (d.id === target.dayId ? { ...d, title: suggestion } : d)) };
      case 'day_description':
        return {
          ...content,
          days: content.days.map((d) => (d.id === target.dayId ? { ...d, description: suggestion } : d))
        };
      case 'service_description':
        return {
          ...content,
          days: content.days.map((d) =>
            d.id === target.dayId
              ? { ...d, services: d.services.map((s) => (s.id === target.serviceId ? { ...s, description: suggestion } : s)) }
              : d
          )
        };
      case 'custom':
        return content;
    }
  }
}
