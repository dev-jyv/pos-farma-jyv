import { DecimalPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { DialogModule } from 'primeng/dialog';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { ProgressSpinnerModule } from 'primeng/progressspinner';
import { SelectModule } from 'primeng/select';
import {
  EMPTY,
  Subject,
  Subscription,
  catchError,
  debounceTime,
  distinctUntilChanged,
  finalize,
  interval,
  switchMap,
  takeWhile,
  timeout,
} from 'rxjs';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';

import { environment } from '../../../../environments/environment';
import { getApiErrorMessage, getApiErrorStatus } from '../../../core/api/api.utils';
import { NotificationService } from '../../../core/notifications/notification.service';
import { CartLine, CouponDto, Customer, PaymentMethod, Sale, SaleCoupon } from '../../../shared/models';
import {
  CONTROLLED_GROUP_RULES,
  ControlledGroupRule,
  getControlledRule,
  isValidDoctorLicense,
  resolveControlledRequirements,
  validatePrescription,
} from '../../../shared/utils/controlled';
import {
  commissionTotalOf,
  isProductLine,
  isServiceLine,
  lineGross,
  lineName,
  lineNeedsProvider,
  lineTaxable,
  servicesTotalOf,
} from '../../../shared/utils/cart-line';
import {
  prescriptionCommissionAmount,
  prescriptionRateOf,
} from '../../../shared/utils/complete-prescription';
import { previewTaxSummary } from '../../../shared/utils/taxes';
import { formatCountdown, pointOrderSecondsLeft } from '../../../shared/utils/point-order';
import { CashDrawerService } from '../services/cash-drawer.service';
import { CustomerService } from '../services/customer.service';
import {
  MercadoPagoService,
  POINT_ORDER_PENDING_STATUSES,
  PointDevice,
  PointOrder,
} from '../services/mercado-pago.service';
import { SaleService, newIdempotencyKey } from '../services/sale.service';
import { PromoService, closedPromotionFromError } from '../services/promo.service';
import { CouponService } from '../services/coupon.service';
import { ServiceCatalogService } from '../services/service-catalog.service';
import { roundMoney } from '../../../shared/utils/money';
import { resolveTender } from '../../../shared/utils/tender';

/** Mismas reglas que el backend (`schemas/common.ts`): un RFC que pasa aquí y no allá deja la venta cobrada y rechazada. */
const RFC_PATTERN = /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const CASH_QUICK_AMOUNTS = [0, 10, 20, 50, 100, 200];

/**
 * Motivo por el que aún no se puede cobrar. El `id` es estable por causa (no por
 * texto) para dos cosas: dar una llave de `@for` que no recree la lista cada vez que
 * cambia la redacción del mensaje, y poder señalar con `aria-describedby` el campo
 * concreto que hay que corregir.
 */
export type CheckoutBlockerId = 'prescription' | 'tender' | 'card' | 'cash' | 'billing';

export interface CheckoutBlocker {
  id: CheckoutBlockerId;
  texto: string;
}

/**
 * Enfoca y selecciona el `input` real: `pInputText` es el input mismo, mientras que
 * `p-inputnumber` monta un wrapper con el input dentro.
 */
function focusInput(host: HTMLElement | undefined): void {
  const input =
    host instanceof HTMLInputElement ? host : (host?.querySelector('input') ?? null);
  input?.focus();
  input?.select();
}

/** Sin respuesta de la terminal en este tiempo, el cajero puede registrar sin ella. */
const TERMINAL_TIMEOUT_MS = 15_000;

@Component({
  selector: 'app-checkout',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DecimalPipe,
    FormsModule,
    TranslatePipe,
    ButtonModule,
    CheckboxModule,
    DialogModule,
    InputNumberModule,
    InputTextModule,
    ProgressSpinnerModule,
    SelectModule,
  ],
  templateUrl: './checkout.html',
  host: {
    // Teclado primero: F9 cobra, Alt+1/2/3 cambia método. Se escucha en documento
    // porque el diálogo de PrimeNG monta su propio contenedor fuera del componente.
    '(document:keydown.f9)': 'confirmFromHotkey($event)',
    '(document:keydown)': 'onMethodHotkey($event)',
  },
})
export class Checkout {
  private readonly saleService = inject(SaleService);
  private readonly customerService = inject(CustomerService);
  private readonly mercadoPago = inject(MercadoPagoService);
  private readonly notifications = inject(NotificationService);
  private readonly translate = inject(TranslateService);

  private t(key: string, params?: Record<string, unknown>): string {
    return this.translate.instant(key, params) as string;
  }
  private readonly cashDrawer = inject(CashDrawerService);
  private readonly promoService = inject(PromoService);
  private readonly couponService = inject(CouponService);
  private readonly serviceCatalog = inject(ServiceCatalogService);
  /**
   * `takeUntilDestroyed()` sin argumento exige contexto de inyección, y el sondeo
   * de la terminal arranca dentro de un `subscribe` (ya fuera de él): sin este
   * `DestroyRef` explícito, `pollOrder` reventaba con NG0203 y el cobro con
   * tarjeta se quedaba sin seguimiento.
   */
  private readonly destroyRef = inject(DestroyRef);
  private readonly customerSearch$ = new Subject<string>();

  // `read: ElementRef` para tomar el host y buscar el `input` real de PrimeNG.
  private readonly amountInput = viewChild('amountInput', { read: ElementRef<HTMLElement> });
  private readonly prescriptionInput = viewChild('prescriptionInput', {
    read: ElementRef<HTMLElement>,
  });

  readonly visible = input(false);
  readonly cart = input<CartLine[]>([]);
  readonly subtotal = input(0);
  readonly discountTotal = input(0);
  readonly total = input(0);
  readonly cashSessionId = input('');
  /**
   * Cupón aplicado en la venta (SPEC 47) y su resumen para el ticket. Se
   * aplica y se quita en la pantalla de venta, no aquí: con el cobro abierto el
   * total no cambia (el cambio y la order de la terminal ya van calculados).
   */
  readonly coupon = input<CouponDto | null>(null);
  readonly couponSummary = input<SaleCoupon | null>(null);
  /** Descuento del cupón de venta → `saleDiscountAmount` (0 sin cupón de venta). */
  readonly saleDiscountAmount = input(0);

  readonly closed = output<void>();
  readonly completed = output<Sale>();
  /**
   * Llave de idempotencia del cobro recién abierto (SPEC 66): la pantalla de
   * venta la guarda en el borrador del ticket. Tras un apagón, un borrador con
   * la llave de una venta ya registrada no se puede volver a cobrar.
   */
  readonly chargeKeyIssued = output<string>();
  /**
   * Una promo del ticket cerró antes de registrar la venta (nombre de la promo).
   * La venta **no** se registró: la pantalla de venta refresca las promociones,
   * recalcula el ticket y pide volver a cobrar.
   */
  readonly promotionClosed = output<string>();
  /**
   * El cupón dejó de ser válido con el cobro abierto (venció o se dio de baja;
   * mensaje para el cajero). La venta **no** se registró: la pantalla quita el
   * cupón, recalcula y pide volver a cobrar, igual que con una promo cerrada.
   */
  readonly couponExpired = output<string>();

  readonly paymentMethods: { labelKey: string; value: PaymentMethod; icon: string }[] = [
    { labelKey: 'payment.cash', value: 'cash', icon: 'pi pi-wallet' },
    { labelKey: 'payment.card', value: 'card', icon: 'pi pi-credit-card' },
    { labelKey: 'payment.mixed', value: 'mixed', icon: 'pi pi-arrows-h' },
  ];

  /**
   * Con la terminal Point desactivada, tarjeta y mixto se **registran** igual que
   * el efectivo: no se manda nada a la TPV y no hay order que esperar. El flujo de
   * orders sigue completo debajo; se reactiva con `mercadoPago.terminalEnabled`.
   */
  readonly terminalEnabled = environment.mercadoPago.terminalEnabled;
  /**
   * El cajero eligió registrar la tarjeta sin orden Point (SPEC 74): solo se ofrece
   * si no hay terminal o falla la conexión. Esa venta usa la tasa configurada.
   */
  readonly manualCard = signal(false);
  /** La tarjeta de este cobro pasa por la Point. */
  readonly usePoint = computed(() => this.terminalEnabled && !this.manualCard());
  /**
   * La terminal no respondió: la orden no llegó por red o tiempo de espera, o el
   * cajero canceló una orden que la terminal nunca tomó.
   */
  readonly terminalUnreachable = signal(false);
  /**
   * Nunca con una orden viva o rechazada (`failed`): registrar encima podría cobrar
   * dos veces o saltar un rechazo. Una orden vencida o cancelada ya no cobra.
   */
  readonly canRegisterWithoutTerminal = computed(() => {
    if (!this.usePoint() || this.devicesLoading()) {
      return false;
    }
    const status = this.cardOrder()?.status;
    if (status === 'expired' || status === 'canceled') {
      return true;
    }
    return (
      !this.cardOrder() &&
      (this.devicesError() !== null || this.devices().length === 0 || this.terminalUnreachable())
    );
  });

  readonly paymentMethod = signal<PaymentMethod>('cash');
  readonly amountReceived = signal<number>(0);
  /** Monto que se cobra con tarjeta en pago mixto; el resto va en efectivo. */
  readonly cardAmountInput = signal<number>(0);
  readonly submitting = signal(false);
  /**
   * Llave de idempotencia del cobro en curso: se genera al abrir el diálogo y se
   * reusa en cada reintento de "Confirmar venta", así un timeout no duplica la venta.
   */
  private idempotencyKey = newIdempotencyKey();
  /** Intentos de cobro enviados a la terminal para este mismo cobro. */
  private cardAttempt = 0;

  readonly devices = signal<PointDevice[]>([]);
  readonly selectedDeviceId = signal<string | null>(null);
  readonly cardOrder = signal<PointOrder | null>(null);
  readonly cardPolling = signal(false);
  readonly devicesLoading = signal(false);
  readonly devicesError = signal<string | null>(null);
  readonly activatingPdv = signal(false);
  /** Cancelación en vuelo; bloquea el botón para no mandar dos veces la baja. */
  readonly cancelingCard = signal(false);
  /** Momento en que la orden salió a la terminal, para la cuenta atrás. */
  private readonly cardOrderStartedAt = signal<number | null>(null);
  /** Reloj de la cuenta atrás; solo corre mientras hay una orden viva. */
  private readonly tick = toSignal(interval(1000), { initialValue: 0 });

  readonly doctorName = signal('');
  readonly doctorLicense = signal('');
  /** Doctores dados de alta en el panel (los mismos de los servicios); llenan nombre y cédula. */
  readonly doctorOptions = computed(() =>
    this.serviceCatalog.providers().filter((provider) => provider.isActive !== false),
  );
  /** `null` = otro médico, capturado a mano. */
  readonly selectedDoctorId = signal<string | null>(null);
  /**
   * El cliente surtió toda la receta: el doctor registrado gana un % del total de
   * la venta (el monto que se paga lo decide el backend). La casilla se ve en
   * todas las ventas, pero solo se activa con al menos un servicio en el ticket.
   */
  readonly prescriptionComplete = signal(false);
  readonly canCompletePrescription = computed(
    () => this.serviceLines().length > 0 && this.doctorOptions().length > 0,
  );
  /** Marcada **y** permitida: es lo único que se manda y lo único que exige doctor. */
  readonly completeActive = computed(
    () => this.prescriptionComplete() && this.canCompletePrescription(),
  );
  /** Regla o motivo que acompaña a la casilla, siempre visible (llave de i18n). */
  readonly completeHintKey = computed(() => {
    if (!this.serviceLines().length) {
      return 'checkout.complete.needsService';
    }
    return this.doctorOptions().length
      ? 'checkout.complete.rule'
      : 'checkout.complete.needsRegisteredDoctor';
  });
  readonly completeDoctor = computed(
    () => this.doctorOptions().find((option) => option.id === this.selectedDoctorId()) ?? null,
  );
  /** Tasa a mostrar en la regla: la del doctor elegido, o la de omisión. */
  readonly completeRate = computed(() => prescriptionRateOf(this.completeDoctor()));
  readonly completeCommission = computed(() =>
    prescriptionCommissionAmount(this.total(), this.completeRate()),
  );
  /** Doctor que llenó la propia casilla: al desmarcarla se quita solo ese. */
  private autoFilledDoctorId: string | null = null;
  readonly prescriptionFolio = signal('');
  /** Confirmación física: la receta se quedó en la farmacia (grupos I a III). */
  readonly prescriptionRetained = signal(false);

  readonly customerQuery = signal('');
  readonly customerResults = signal<Customer[]>([]);
  readonly selectedCustomer = signal<Customer | null>(null);
  readonly showNewCustomer = signal(false);
  readonly newCustomerName = signal('');
  readonly newCustomerRfc = signal('');

  /**
   * Cliente y facturación arrancan plegados: la venta de mostrador típica es a
   * público general, y cada campo visible es un campo que el cajero recorre con Tab.
   */
  readonly customerPanelOpen = signal(false);

  /**
   * La receta siempre es alcanzable, incluso cuando el grupo no la exige: en grupos
   * V/VI el cajero puede registrarla como trazabilidad voluntaria y `confirm()` la
   * manda si hay médico + cédula. Antes el panel solo se pintaba si ya había datos,
   * datos que solo podían teclearse dentro del propio panel. Arranca abierto cuando
   * la venta sí la exige (ver `reset()`).
   */
  readonly prescriptionPanelOpen = signal(false);

  readonly requiresInvoice = signal(false);
  readonly billingRfc = signal('');
  readonly billingName = signal('');
  readonly billingUsoCfdi = signal('G03');
  readonly billingEmail = signal('');

  readonly quickAmounts = CASH_QUICK_AMOUNTS;
  readonly usoCfdiOptions = [
    { label: this.t('checkout.cfdi.G03'), value: 'G03' },
    { label: this.t('checkout.cfdi.D01'), value: 'D01' },
    { label: this.t('checkout.cfdi.S01'), value: 'S01' },
  ];

  /**
   * Requisitos COFEPRIS del ticket (receta, folio, retención, libro de control),
   * resueltos con las mismas reglas que aplica el backend antes de registrar la venta.
   */
  readonly controlled = computed(() =>
    // Solo la rama de producto: un servicio nunca es sustancia controlada, así
    // que una consulta no puede exigir receta ni folio.
    resolveControlledRequirements(this.cart().filter(isProductLine).map((line) => line.product)),
  );
  readonly needsPrescription = computed(() => this.controlled().requiresPrescription);
  readonly needsFolio = computed(() => this.controlled().requiresFolio);
  readonly needsRetention = computed(() => this.controlled().requiresRetention);
  readonly controlledGroupLabels = computed(() =>
    this.controlled().groups.map((group) => CONTROLLED_GROUP_RULES[group].label),
  );
  /** Partidas controladas, para que el cajero sepa cuál medicamento exige la receta. */
  readonly controlledLines = computed(() =>
    this.cart()
      .filter(isProductLine)
      .map((line) => ({
        name: line.product.name,
        rule: getControlledRule(line.product.controlledGroup),
      }))
      .filter((line): line is { name: string; rule: ControlledGroupRule } => line.rule !== null),
  );
  readonly prescriptionError = computed(() => {
    const key = validatePrescription(this.controlled(), {
      doctorName: this.doctorName(),
      doctorLicense: this.doctorLicense(),
      folio: this.prescriptionFolio(),
      retained: this.prescriptionRetained(),
    });
    if (key) {
      return this.t(key, { labels: this.controlledGroupLabels().join(', ') });
    }
    // Sin doctor de la lista (o sin cédula válida) la receta no viaja y la comisión
    // se perdería en silencio: mejor detener el cobro que descubrirlo en nómina.
    return this.completeActive() && !(this.selectedDoctorId() && this.hasPrescriptionData())
      ? this.t('checkout.complete.needsDoctor')
      : null;
  });

  /**
   * Desglose fiscal del ticket antes de cobrar (base, IVA 16%/0%, IEPS). El precio de
   * catálogo trae impuestos incluidos, así que se calcula hacia atrás igual que el
   * backend; la venta guardada llevará el desglose que él calcule.
   */
  readonly taxSummary = computed(() =>
    // `lineTaxable` traduce el `taxMode` del servicio a las banderas fiscales
    // que `taxes.ts` ya entiende: un ticket mixto desglosa impuestos sin tocar
    // esa utilidad.
    previewTaxSummary(
      this.cart().map((line) => ({ product: lineTaxable(line), grossAmount: lineGross(line) })),
      // El cupón de venta se prorratea antes del desglose, como en el backend.
      this.saleDiscountAmount(),
    ),
  );

  /* ── Servicios del ticket ─────────────────────────────────────────────── */

  readonly serviceLines = computed(() => this.cart().filter(isServiceLine));
  readonly servicesTotal = computed(() => servicesTotalOf(this.cart()));
  readonly commissionTotal = computed(() => commissionTotalOf(this.cart()));
  /**
   * Servicios que exigen doctor y todavía no lo tienen. Bloquea el cobro: la
   * comisión no se puede acreditar a nadie después, y el corte la necesita.
   */
  readonly servicesMissingProvider = computed(() =>
    this.cart().filter(lineNeedsProvider).map((line) => lineName(line)),
  );
  readonly deviceOptions = computed(() =>
    this.devices().map((device) => ({
      ...device,
      label: `${device.id} · ${device.operatingMode || '—'}`,
    })),
  );
  readonly selectedDevice = computed(
    () => this.devices().find((device) => device.id === this.selectedDeviceId()) ?? null,
  );
  /**
   * Monto que la tarjeta cubre. En `mixed` manda el monto de la order Point ya
   * creada (es lo que el backend usa para calcular la parte en efectivo); mientras
   * no exista la order se usa lo capturado por el cajero.
   */
  readonly cardAmount = computed<number | null>(() => {
    const method = this.paymentMethod();
    if (method === 'card') {
      return this.total();
    }
    if (method !== 'mixed') {
      return null;
    }
    const order = this.cardOrder();
    return order && this.cardAmountLocked()
      ? roundMoney(Number(order.amount))
      : roundMoney(this.cardAmountInput());
  });

  /** Reparto efectivo/tarjeta con la misma regla que aplica el backend. */
  readonly tender = computed(() =>
    resolveTender({
      paymentMethod: this.paymentMethod(),
      total: this.total(),
      amountReceived: this.paymentMethod() === 'card' ? null : this.amountReceived(),
      cardAmount: this.cardAmount(),
    }),
  );

  readonly cashDue = computed(() => this.tender().cashDue);
  readonly change = computed(() => this.tender().change);
  readonly shortfall = computed(() => this.tender().shortfall);
  readonly cashSatisfied = computed(() => this.tender().cashSatisfied);
  readonly tenderError = computed(() => {
    const key = this.tender().error;
    return key ? this.t(key) : null;
  });
  /** Lo que se manda a la terminal: el total, o solo la parte con tarjeta en mixto. */
  readonly cardChargeAmount = computed(() =>
    this.paymentMethod() === 'mixed' ? roundMoney(this.cardAmountInput()) : this.total(),
  );
  readonly cardOrderApproved = computed(() => this.cardOrder()?.status === 'processed');
  /**
   * Cuenta atrás de la orden en la terminal (`m:ss`). Mercado Pago la vence a los
   * 15 minutos; sin verlo, el cajero interpretaba el vencimiento como que la
   * terminal se colgó y remandaba el cobro a ciegas.
   */
  readonly cardCountdown = computed(() => {
    if (!this.cardOrder() || this.cardOrderApproved()) {
      return null;
    }
    this.tick();
    return formatCountdown(pointOrderSecondsLeft(this.cardOrderStartedAt(), Date.now()));
  });
  /**
   * El monto con tarjeta queda fijo mientras la order está viva (en curso o
   * aprobada). Si la terminal falló o expiró se libera para reintentar con otro
   * reparto sin tener que cerrar el diálogo.
   */
  readonly cardAmountLocked = computed(() => {
    const order = this.cardOrder();
    if (!order) {
      return false;
    }
    return order.status === 'processed' || POINT_ORDER_PENDING_STATUSES.includes(order.status);
  });
  readonly prescriptionOk = computed(() => this.prescriptionError() === null);
  /**
   * Hay datos de receta que guardar. Se manda también cuando el grupo no la exige
   * (grupos V/VI) si el cajero la capturó: es trazabilidad que ya escribió a mano.
   */
  readonly hasPrescriptionData = computed(
    () => this.doctorName().trim().length > 0 && isValidDoctorLicense(this.doctorLicense()),
  );
  readonly billingOk = computed(() => {
    if (!this.requiresInvoice()) {
      return true;
    }
    const email = this.billingEmail().trim();
    return (
      RFC_PATTERN.test(this.billingRfc().trim()) &&
      this.billingName().trim().length > 0 &&
      (!email || EMAIL_PATTERN.test(email))
    );
  });
  readonly itemCount = computed(() =>
    this.cart().reduce((sum, line) => sum + line.quantity, 0),
  );

  /**
   * Por qué no se puede cobrar todavía, en el orden en que el cajero lo resuelve.
   * Un botón deshabilitado sin motivo visible es la queja número uno en caja.
   */
  readonly blockers = computed<CheckoutBlocker[]>(() => {
    const reasons: CheckoutBlocker[] = [];
    const prescription = this.prescriptionError();
    if (prescription) {
      reasons.push({ id: 'prescription', texto: prescription });
    }
    const tender = this.tenderError();
    if (tender) {
      reasons.push({ id: 'tender', texto: tender });
    }
    if (
      this.usePoint() &&
      (this.paymentMethod() === 'card' || this.paymentMethod() === 'mixed') &&
      !this.cardOrderApproved()
    ) {
      reasons.push({ id: 'card', texto: this.t('checkout.msg.needsCardApproval') });
    }
    if (this.cashDue() > 0 && !this.cashSatisfied()) {
      reasons.push({ id: 'cash', texto: this.t('checkout.msg.needsCash', { amount: this.shortfall().toFixed(2) }) });
    }
    if (this.requiresInvoice() && !this.billingOk()) {
      reasons.push({
        id: 'billing',
        texto: this.t('checkout.msg.needsBilling'),
      });
    }
    return reasons;
  });

  /** Causas activas, para marcar `aria-invalid` en el campo que hay que corregir. */
  private readonly blockerIds = computed(() => new Set(this.blockers().map((item) => item.id)));

  /** `true` si el motivo `id` está bloqueando el cobro ahora mismo. */
  isBlocked(id: CheckoutBlockerId): boolean {
    return this.blockerIds().has(id);
  }

  /** Id del elemento que describe el motivo, o `null` si ese motivo no está activo. */
  blockerDescribedBy(id: CheckoutBlockerId): string | null {
    return this.blockerIds().has(id) ? `checkout-blocker-${id}` : null;
  }

  readonly canConfirm = computed(() => {
    if (this.submitting() || !this.prescriptionOk() || !this.billingOk() || this.tenderError()) {
      return false;
    }
    if (this.paymentMethod() === 'cash') {
      return this.cashSatisfied();
    }
    if (this.paymentMethod() === 'card') {
      // Sin terminal es un registro: el cajero afirma que la tarjeta se cobró,
      // igual que afirma haber recibido el efectivo.
      return this.usePoint() ? this.cardOrderApproved() : true;
    }
    // Mixto: con terminal, la tarjeta debe estar aprobada **y** el efectivo cubrir
    // el resto — con uno solo de los dos la venta quedaría cobrada a medias. Sin
    // terminal basta con que el reparto sea válido y el efectivo alcance.
    return (this.usePoint() ? this.cardOrderApproved() : true) && this.cashSatisfied();
  });

  constructor() {
    this.customerSearch$
      .pipe(
        debounceTime(300),
        distinctUntilChanged(),
        switchMap((term) => this.customerService.search(term)),
        takeUntilDestroyed(),
      )
      .subscribe((customers) => this.customerResults.set(customers));

    effect(() => {
      if (!this.visible()) {
        return;
      }
      this.reset();
      // Las terminales se piden al elegir tarjeta o mixto (`applyPaymentMethod`):
      // una venta en efectivo no gasta una llamada a Mercado Pago.
    });
  }

  /**
   * Al abrir, el foco va al campo que bloquea: la receta cuando el grupo la exige,
   * el efectivo en cualquier otro caso. Así el cobro típico es abrir → teclear → F9.
   */
  onDialogShow(): void {
    if (this.needsPrescription()) {
      focusInput(this.prescriptionInput()?.nativeElement);
      return;
    }
    this.focusAmount();
  }

  /** F9 cobra desde cualquier campo del diálogo, como el F9 que lo abrió. */
  confirmFromHotkey(event: Event): void {
    if (!this.visible()) {
      return;
    }
    event.preventDefault();
    if (this.canConfirm()) {
      this.confirm();
      return;
    }
    const [firstBlocker] = this.blockers();
    if (firstBlocker) {
      this.notifications.error(firstBlocker.texto);
    }
  }

  /**
   * Alt+1/2/3 selecciona método. Con Alt para no comerse los dígitos: el cajero
   * teclea montos y códigos todo el tiempo.
   */
  onMethodHotkey(event: KeyboardEvent): void {
    if (!this.visible() || !event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    // `event.code`, no `event.key`: en macOS Option+1/2/3 produce '¡', '™', '£'.
    const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1];
    const method = digit ? this.paymentMethods[Number(digit) - 1] : undefined;
    if (!method) {
      return;
    }
    event.preventDefault();
    this.selectPaymentMethod(method.value);
  }

  selectPaymentMethod(method: PaymentMethod): void {
    if (method === this.paymentMethod()) {
      return;
    }
    if (this.cardOrderApproved()) {
      // Cambiar de método con un cobro ya aprobado dejaría dinero cobrado fuera de
      // la venta: el reembolso es una decisión explícita, no un efecto secundario.
      this.notifications.error(
        this.t('checkout.msg.cardAlreadyApproved'),
      );
      return;
    }
    if (this.cardOrder()) {
      // Order viva sin aprobar: el método solo cambia si la terminal confirma la
      // cancelación. Cambiarlo antes dejaba el cobro anterior en pie.
      this.cancelCardPayment(() => this.applyPaymentMethod(method));
      return;
    }
    this.applyPaymentMethod(method);
  }

  private applyPaymentMethod(method: PaymentMethod): void {
    this.paymentMethod.set(method);
    this.terminalUnreachable.set(false);
    if (method === 'cash') {
      this.amountReceived.set(this.total());
    }
    if (method === 'mixed') {
      // Arranca a mitades: el cajero ajusta el monto con tarjeta y el efectivo se recalcula.
      this.cardAmountInput.set(roundMoney(this.total() / 2));
      this.amountReceived.set(this.cashDue());
    }
    if ((method === 'card' || method === 'mixed') && this.devices().length === 0 && !this.devicesLoading()) {
      this.loadDevices();
    }
    // El campo que toca teclear cambia con el método; el foco lo sigue.
    if (method === 'cash' || method === 'mixed') {
      queueMicrotask(() => this.focusAmount());
    }
  }

  private focusAmount(): void {
    focusInput(this.amountInput()?.nativeElement);
  }

  setCardAmount(amount: number): void {
    if (this.cardAmountLocked()) {
      // Mientras la order vive, el monto con tarjeta lo fija la terminal.
      return;
    }
    this.cardAmountInput.set(Math.max(0, roundMoney(amount)));
    this.amountReceived.set(this.cashDue());
  }

  setQuickAmount(amount: number): void {
    if (amount === 0) {
      this.amountReceived.set(this.cashDue());
      return;
    }
    this.amountReceived.update((current) => roundMoney(current + amount));
  }

  onCustomerQuery(term: string): void {
    this.customerQuery.set(term);
    this.customerSearch$.next(term);
  }

  pickCustomer(customer: Customer): void {
    this.selectedCustomer.set(customer);
    this.customerQuery.set(customer.name);
    this.customerResults.set([]);
    if (this.requiresInvoice()) {
      this.billingName.set(customer.name);
      this.billingRfc.set(customer.rfc ?? '');
      this.billingEmail.set(customer.email ?? '');
    }
  }

  clearCustomer(): void {
    this.selectedCustomer.set(null);
    this.customerQuery.set('');
  }

  createCustomer(): void {
    const name = this.newCustomerName().trim();
    if (!name) {
      this.notifications.error(this.t('checkout.msg.customerNameRequired'));
      return;
    }
    this.customerService
      .create({
        name,
        rfc: this.newCustomerRfc().trim() || undefined,
      })
      .subscribe({
        next: (customer) => {
          this.showNewCustomer.set(false);
          this.newCustomerName.set('');
          this.newCustomerRfc.set('');
          this.pickCustomer(customer);
          this.notifications.success(this.t('checkout.msg.customerCreated'));
        },
        error: (error) => this.notifications.error(getApiErrorMessage(error)),
      });
  }

  toggleInvoice(checked: boolean): void {
    this.requiresInvoice.set(checked);
    if (checked) {
      const customer = this.selectedCustomer();
      if (customer) {
        this.billingName.set(customer.name);
        this.billingRfc.set(customer.rfc ?? '');
        this.billingEmail.set(customer.email ?? '');
      }
    }
  }

  loadDevices(): void {
    // Con la terminal desactivada no hay a quién preguntar: evita el 404/aviso
    // "no hay terminales vinculadas" en cada apertura del cobro.
    if (!this.terminalEnabled) {
      return;
    }
    this.devicesLoading.set(true);
    this.devicesError.set(null);
    this.terminalUnreachable.set(false);
    this.mercadoPago.listDevices().pipe(timeout(TERMINAL_TIMEOUT_MS)).subscribe({
      next: (devices) => {
        this.devices.set(devices);
        this.selectedDeviceId.set(this.mercadoPago.preferredDevice(devices)?.id ?? null);
        this.devicesLoading.set(false);
        if (devices.length === 0) {
          this.devicesError.set(
            this.t('checkout.msg.noTerminals'),
          );
        }
      },
      error: (error) => {
        this.devices.set([]);
        this.selectedDeviceId.set(null);
        this.devicesLoading.set(false);
        this.devicesError.set(getApiErrorMessage(error));
        this.notifications.error(getApiErrorMessage(error));
      },
    });
  }

  activatePdv(): void {
    const device = this.selectedDevice();
    if (!device) {
      return;
    }
    this.activatingPdv.set(true);
    this.mercadoPago.setDeviceOperatingMode(device.id, 'PDV').subscribe({
      next: (updated) => {
        this.devices.update((list) =>
          list.map((item) => (item.id === updated.id ? updated : item)),
        );
        this.activatingPdv.set(false);
        this.notifications.success(this.t('checkout.msg.terminalActivated'));
      },
      error: (error) => {
        this.activatingPdv.set(false);
        this.notifications.error(getApiErrorMessage(error));
      },
    });
  }

  startCardPayment(): void {
    const deviceId = this.selectedDeviceId();
    if (!deviceId) {
      this.notifications.error(this.t('checkout.msg.selectTerminal'));
      return;
    }
    const amount = this.cardChargeAmount();
    if (this.paymentMethod() === 'mixed' && this.tenderError()) {
      this.notifications.error(this.tenderError()!);
      return;
    }
    // La referencia se ata al cobro (idempotencyKey), no al reloj: la order queda
    // trazable a la venta. El sufijo distingue reintentos, porque una order muerta
    // sigue ocupando su referencia en Mercado Pago.
    this.cardAttempt += 1;
    const reference = `sale-${this.idempotencyKey}-${this.cardAttempt}`;
    this.terminalUnreachable.set(false);
    this.mercadoPago.createOrder(deviceId, amount, reference).pipe(timeout(TERMINAL_TIMEOUT_MS)).subscribe({
      next: (order) => {
        this.cardOrder.set(order);
        this.cardOrderStartedAt.set(Date.now());
        this.pollOrder(order.id);
      },
      error: (error: unknown) => {
        // Solo red o tiempo de espera: un 409/5xx puede venir con la orden ya creada
        // en Mercado Pago, y registrar sin terminal dejaría un cobro huérfano.
        const status = getApiErrorStatus(error);
        this.terminalUnreachable.set(status === 0 || status === null);
        this.notifications.error(getApiErrorMessage(error));
      },
    });
  }

  /** Registra la tarjeta sin orden Point; solo cuando no hay terminal o falla la conexión. */
  registerWithoutTerminal(): void {
    if (this.canRegisterWithoutTerminal()) {
      this.manualCard.set(true);
    }
  }

  /** Vuelve a cobrar por la Point tras elegir registrar sin terminal. */
  useTerminal(): void {
    this.manualCard.set(false);
    this.loadDevices();
  }

  /** Reintenta tras un rechazo de la terminal sin cancelar (la order ya está muerta). */
  retryCardPayment(): void {
    this.cardOrder.set(null);
    this.cardOrderStartedAt.set(null);
    this.cardPolling.set(false);
    this.startCardPayment();
  }

  /**
   * Cancela el cobro en la terminal. El estado local **solo** se limpia cuando
   * Mercado Pago confirma la cancelación: olvidarla de forma optimista dejaba una
   * orden viva que el cajero ya no veía y que la terminal podía cobrar después,
   * encima del cobro que la sustituyó.
   */
  cancelCardPayment(onCanceled?: () => void): void {
    const order = this.cardOrder();
    if (!order) {
      onCanceled?.();
      return;
    }
    this.cancelingCard.set(true);
    this.mercadoPago
      .cancelOrder(order.id)
      .pipe(finalize(() => this.cancelingCard.set(false)))
      .subscribe({
        next: () => {
          this.stopPolling();
          // Cancelada sin aprobar: la terminal no la tomó (apagada o sin red).
          this.terminalUnreachable.set(true);
          this.cardOrder.set(null);
          this.cardOrderStartedAt.set(null);
          onCanceled?.();
        },
        error: (error: unknown) => this.notifications.error(getApiErrorMessage(error)),
      });
  }

  /** Sondeo de la order en curso; se corta al cerrar o reabrir el diálogo. */
  private pollSub: Subscription | null = null;

  private stopPolling(): void {
    this.pollSub?.unsubscribe();
    this.pollSub = null;
    this.cardPolling.set(false);
  }

  private pollOrder(orderId: string): void {
    this.stopPolling();
    this.cardPolling.set(true);
    this.pollSub = interval(2000)
      .pipe(
        switchMap(() => this.mercadoPago.getOrder(orderId).pipe(catchError(() => EMPTY))),
        takeWhile((order) => POINT_ORDER_PENDING_STATUSES.includes(order.status), true),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((order) => {
        this.cardOrder.set(order);
        if (!POINT_ORDER_PENDING_STATUSES.includes(order.status)) {
          this.cardPolling.set(false);
        }
        if (order.status === 'processed' && this.paymentMethod() === 'mixed') {
          // El monto real de la order es el que define la parte en efectivo.
          this.amountReceived.set(this.cashDue());
        }
        if (order.status === 'processed') {
          // Auto-confirma cuando ya no hay bloqueos (tarjeta pura, o mixto con
          // efectivo suficiente y receta/factura OK). Si no, el cajero ve el voucher
          // de la Point y se va sin Confirmar → sin ticket FarmaJyV.
          queueMicrotask(() => this.tryAutoConfirmAfterCard());
        }
        if (order.status === 'failed' || order.status === 'expired') {
          this.notifications.error(this.t('checkout.msg.terminalError'));
        }
      });
  }

  /**
   * Tras `processed` en la Point: registra la venta sola si `canConfirm()`. Así el
   * ticket de farmacia (print al completar) no depende de un segundo clic que a
   * menudo se omite porque la terminal ya imprimió su voucher.
   */
  private tryAutoConfirmAfterCard(): void {
    if (!this.visible() || this.submitting() || !this.canConfirm()) {
      return;
    }
    this.confirm();
  }

  confirm(): void {
    if (!this.canConfirm()) {
      return;
    }
    // El cobro pudo quedarse abierto mientras la promo vencía o el pull de cada
    // hora traía su baja: registrarla así sube una venta marcada para revisión
    // con un precio que ya no existe. Se corta aquí, con el cliente enfrente.
    //
    // **Salvo que la terminal ya cobró**: con la tarjeta aprobada el cliente pagó
    // ese monto, y no registrar la venta dejaría el cargo sin venta. El backend
    // acepta la venta y la marca para revisión, que es lo correcto en ese caso.
    if (!this.cardOrderApproved()) {
      const closed = this.promoService.findClosedPromotion(this.cart());
      if (closed) {
        this.promotionClosed.emit(closed);
        return;
      }
      // Lo mismo con el cupón: vencido o dado de baja con el reloj de la caja,
      // se quita antes de registrar. Con la tarjeta aprobada sí se registra: el
      // servidor lo acepta y lo marca para revisión.
      const coupon = this.coupon();
      const issue = coupon ? this.couponService.windowIssue(coupon) : null;
      if (issue) {
        this.couponExpired.emit(issue.message);
        return;
      }
    }
    this.submitting.set(true);
    const customer = this.selectedCustomer();
    const payload = this.saleService.buildPayload(
      this.cart(),
      // Solo un cupón de venta llena el descuento a nivel venta (SPEC 47).
      this.saleDiscountAmount(),
      this.paymentMethod(),
      this.paymentMethod() === 'card' ? null : this.amountReceived(),
      this.cardOrder()?.id ?? null,
      this.cashSessionId(),
      {
        customerId: customer?.id ?? null,
        customerName: customer?.name ?? null,
        prescription: this.hasPrescriptionData()
          ? {
              doctorName: this.doctorName().trim(),
              doctorLicense: this.doctorLicense().trim(),
              folio: this.prescriptionFolio().trim() || undefined,
              ...this.prescriptionDoctorRef(),
            }
          : null,
        // Solo se manda cuando el grupo lo exige: es la constancia de que la receta
        // se quedó físicamente en la farmacia.
        prescriptionRetained: this.needsRetention() ? this.prescriptionRetained() : undefined,
        billing: this.requiresInvoice()
          ? {
              rfc: this.billingRfc().trim().toUpperCase(),
              name: this.billingName().trim(),
              usoCfdi: this.billingUsoCfdi(),
              email: this.billingEmail().trim() || undefined,
            }
          : null,
        idempotencyKey: this.idempotencyKey,
        // Sin terminal, el reparto del mixto solo lo sabe el POS: el backend ya no
        // puede deducirlo del monto de la order.
        cardAmount:
          this.paymentMethod() === 'mixed' && !this.usePoint()
            ? this.cardAmount()
            : undefined,
        couponCode: this.coupon()?.code ?? null,
      },
    );
    this.saleService
      .create(payload, this.cart(), {
        subtotal: this.subtotal(),
        discountTotal: this.discountTotal(),
        total: this.total(),
        cashDue: this.cashDue(),
        cardAmount: this.cardAmount(),
      }, this.couponSummary())
      .subscribe({
        next: (sale) => {
          this.submitting.set(false);
          if (this.paymentMethod() === 'cash' || this.paymentMethod() === 'mixed') {
            this.cashDrawer.open();
          }
          this.completed.emit(sale);
        },
        error: (error: unknown) => {
          this.submitting.set(false);
          // Rechazo en línea por promo cerrada: la venta no existe en ningún lado
          // (ni en la cola), así que la pantalla puede recalcular y volver a cobrar.
          const closed = closedPromotionFromError(error);
          if (closed) {
            this.promotionClosed.emit(closed);
            return;
          }
          this.notifications.error(getApiErrorMessage(error));
        },
      });
  }

  cancel(): void {
    const order = this.cardOrder();
    if (order && this.cardOrderApproved()) {
      // La terminal ya cobró: cerrar sin registrar la venta deja un cargo sin
      // venta. El diálogo no se deja cerrar hasta confirmar.
      this.notifications.error(this.t('checkout.msg.cardChargedConfirm'));
      return;
    }
    // Cerrar con una order viva: se corta el sondeo (si no, seguiría escribiendo en
    // el cobro siguiente) y se cancela la order en la terminal, o la podrían cobrar
    // después sin venta.
    this.stopPolling();
    if (order && POINT_ORDER_PENDING_STATUSES.includes(order.status)) {
      this.mercadoPago.cancelOrder(order.id).subscribe({
        error: () =>
          this.notifications.error(this.t('checkout.msg.cancelOrderFailed')),
      });
    }
    this.closed.emit();
  }

  private reset(): void {
    // Un sondeo de la apertura anterior no debe escribir en este cobro.
    this.stopPolling();
    // Diálogo abierto = cobro nuevo: llave de idempotencia nueva.
    this.idempotencyKey = newIdempotencyKey();
    this.chargeKeyIssued.emit(this.idempotencyKey);
    this.cardAttempt = 0;
    this.manualCard.set(false);
    this.terminalUnreachable.set(false);
    this.paymentMethod.set('cash');
    this.amountReceived.set(this.total());
    this.cardAmountInput.set(0);
    this.submitting.set(false);
    this.cardOrder.set(null);
    this.cardOrderStartedAt.set(null);
    this.cardPolling.set(false);
    this.devicesError.set(null);
    this.selectedDoctorId.set(null);
    this.prescriptionComplete.set(false);
    this.autoFilledDoctorId = null;
    this.doctorName.set('');
    this.doctorLicense.set('');
    this.prescriptionFolio.set('');
    this.prescriptionRetained.set(false);
    // Abierto solo si el ticket la exige: si no, es un panel opcional y plegado.
    this.prescriptionPanelOpen.set(this.needsPrescription());
    this.customerQuery.set('');
    this.customerResults.set([]);
    this.selectedCustomer.set(null);
    this.showNewCustomer.set(false);
    this.requiresInvoice.set(false);
    this.billingRfc.set('');
    this.billingName.set('');
    this.billingUsoCfdi.set('G03');
    this.billingEmail.set('');
  }

  /** Doctor de la lista y receta completa; nada si el médico se capturó a mano. */
  private prescriptionDoctorRef(): {
    providerId?: string;
    complete?: boolean;
    commissionRate?: number;
  } {
    const providerId = this.selectedDoctorId();
    if (!providerId) {
      return {};
    }
    return {
      providerId,
      ...(this.completeActive() ? { complete: true, commissionRate: this.completeRate() } : {}),
    };
  }

  /**
   * Marca o desmarca la receta completa. Al marcar propone al médico: el que ya
   * esté elegido, el que realizó los servicios del ticket (si es uno solo) o el
   * único registrado; con varios posibles se abre el panel para que lo elijan.
   */
  toggleComplete(checked: boolean): void {
    this.prescriptionComplete.set(checked);
    if (!checked) {
      if (this.autoFilledDoctorId && this.selectedDoctorId() === this.autoFilledDoctorId) {
        this.pickDoctor(null);
      }
      this.autoFilledDoctorId = null;
      return;
    }
    if (this.selectedDoctorId()) {
      return;
    }
    // Un médico capturado a mano no se pisa: el cajero decide si lo cambia.
    const suggested = this.doctorName().trim() ? null : this.suggestedDoctorId();
    if (suggested) {
      this.pickDoctor(suggested);
      this.autoFilledDoctorId = suggested;
    }
    if (!suggested || !this.hasPrescriptionData()) {
      this.prescriptionPanelOpen.set(true);
    }
  }

  private suggestedDoctorId(): string | null {
    const active = this.doctorOptions().map((doctor) => doctor.id);
    const performers = [
      ...new Set(this.serviceLines().flatMap((line) => (line.provider ? [line.provider.id] : []))),
    ].filter((id) => active.includes(id));
    if (performers.length === 1) {
      return performers[0];
    }
    return active.length === 1 ? active[0] : null;
  }

  /**
   * Teclear la cédula suelta al doctor de la lista solo si él ya traía una: si el
   * panel no la tiene, el cajero la está completando y sigue siendo el mismo doctor.
   */
  editLicense(value: string): void {
    if (this.completeDoctor()?.license) {
      this.selectedDoctorId.set(null);
    }
    this.doctorLicense.set(value);
  }

  /** Elegir un doctor registrado llena sus datos; quitarlo deja los campos vacíos para otro médico. */
  pickDoctor(id: string | null): void {
    const provider = this.doctorOptions().find((option) => option.id === id) ?? null;
    this.selectedDoctorId.set(provider?.id ?? null);
    this.doctorName.set(provider?.name ?? '');
    this.doctorLicense.set(provider?.license ?? '');
  }
}
