import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { MessageService } from 'primeng/api';
import { providePrimeNG } from 'primeng/config';
import { NEVER, of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { environment } from '../../../../environments/environment';
import { NotificationService } from '../../../core/notifications/notification.service';
import { CartLine, Product } from '../../../shared/models';
import { CashDrawerService } from '../services/cash-drawer.service';
import { CustomerService } from '../services/customer.service';
import { MercadoPagoService, PointOrder } from '../services/mercado-pago.service';
import { PromoService } from '../services/promo.service';
import { SaleService } from '../services/sale.service';
import { ServiceCatalogService } from '../services/service-catalog.service';
import { Checkout } from './checkout';

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: 'p1',
    sku: 'SKU1',
    name: 'Paracetamol',
    salePrice: 50,
    stock: 10,
    controlledGroup: null,
    ...overrides,
  } as Product;
}

function cart(overrides: Partial<Product> = {}): CartLine[] {
  return [{ kind: 'product', product: product(overrides), quantity: 2, discountAmount: 0 }];
}

function order(status: PointOrder['status'], amount = '100.00'): PointOrder {
  return {
    id: 'o1',
    status,
    statusDetail: null,
    terminalId: 'D1',
    amount,
    externalReference: 'ref',
    paymentId: null,
  };
}

describe('Checkout', () => {
  let fixture: ComponentFixture<Checkout>;
  let component: Checkout;
  let notifyError: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    notifyError = vi.fn();

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        providePrimeNG({}),
        MessageService,
        { provide: NotificationService, useValue: { error: notifyError, success: vi.fn() } },
        { provide: CashDrawerService, useValue: { open: vi.fn() } },
        {
          // Ninguna de estas pruebas ejercita `confirm()`; se sustituye para no
          // arrastrar la cadena `SaleService -> AuthService -> FIREBASE_AUTH`.
          provide: SaleService,
          useValue: {
            buildPayload: vi.fn(),
            create: () => of({}),
          },
        },
        { provide: CustomerService, useValue: { search: () => of([]), create: () => of({}) } },
        {
          provide: MercadoPagoService,
          useValue: {
            listDevices: () => of([{ id: 'D1', operatingMode: 'PDV' }]),
            preferredDevice: (devices: Array<{ id: string }>) => devices[0] ?? null,
            setDeviceOperatingMode: () => of({ id: 'D1', operatingMode: 'PDV' }),
            createOrder: () => of(order('created')),
            getOrder: () => of(order('created')),
            cancelOrder: () => of(undefined),
          },
        },
      ],
    });

    fixture = TestBed.createComponent(Checkout);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('cart', cart());
    fixture.componentRef.setInput('subtotal', 100);
    fixture.componentRef.setInput('total', 100);
    fixture.componentRef.setInput('cashSessionId', 's1');
    fixture.componentRef.setInput('visible', true);
    await fixture.whenStable();
  });

  afterEach(() => {
    environment.mercadoPago.terminalEnabled = false;
  });

  /**
   * `Checkout.terminalEnabled` se lee una sola vez al construir (campo, no señal),
   * así que probar el camino "con TPV emparejada" exige recrear el componente
   * con el flag ya en `true` — tocar `environment` después no lo movería.
   */
  function enableTerminal(): void {
    environment.mercadoPago.terminalEnabled = true;
    fixture = TestBed.createComponent(Checkout);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('cart', cart());
    fixture.componentRef.setInput('subtotal', 100);
    fixture.componentRef.setInput('total', 100);
    fixture.componentRef.setInput('cashSessionId', 's1');
    fixture.componentRef.setInput('visible', true);
  }

  /** SPEC 66: el borrador del ticket guarda la llave del cobro abierto. */
  describe('llave del cobro', () => {
    it('cada apertura emite una llave nueva para el borrador del ticket', () => {
      const llaves: string[] = [];
      // El componente del `beforeEach` ya está abierto: se suscribe y se reabre.
      component.chargeKeyIssued.subscribe((key) => llaves.push(key));
      fixture.componentRef.setInput('visible', false);
      TestBed.tick();
      fixture.componentRef.setInput('visible', true);
      TestBed.tick();
      fixture.componentRef.setInput('visible', false);
      TestBed.tick();
      fixture.componentRef.setInput('visible', true);
      TestBed.tick();

      expect(llaves).toHaveLength(2);
      expect(llaves[0]).not.toBe(llaves[1]);
      expect(llaves[0]).toMatch(/^[A-Za-z0-9_:-]{8,64}$/);
    });
  });

  describe('efectivo', () => {
    it('al abrir arranca en efectivo con el total ya capturado', () => {
      expect(component.paymentMethod()).toBe('cash');
      expect(component.amountReceived()).toBe(100);
      expect(component.canConfirm()).toBe(true);
      expect(component.change()).toBe(0);
    });

    it('calcula el cambio del efectivo recibido', () => {
      component.amountReceived.set(200);
      expect(component.change()).toBe(100);
      expect(component.canConfirm()).toBe(true);
    });

    it('con efectivo de menos bloquea el cobro y dice cuánto falta', () => {
      component.amountReceived.set(80);
      expect(component.cashSatisfied()).toBe(false);
      expect(component.shortfall()).toBe(20);
      expect(component.canConfirm()).toBe(false);
      expect(component.blockers().some((blocker) => blocker.id === 'cash')).toBe(true);
    });

    it('los montos rápidos acumulan y el 0 completa lo que falta', () => {
      component.amountReceived.set(0);
      component.setQuickAmount(50);
      component.setQuickAmount(20);
      expect(component.amountReceived()).toBe(70);

      component.setQuickAmount(0);
      expect(component.amountReceived()).toBe(100);
    });
  });

  describe('tarjeta', () => {
    it('sin aprobación de la terminal no se puede cobrar', () => {
      enableTerminal();
      component.selectPaymentMethod('card');
      expect(component.canConfirm()).toBe(false);
      expect(component.blockers().some((blocker) => blocker.id === 'card')).toBe(true);
    });

    it('con la order aprobada se habilita el cobro', () => {
      component.selectPaymentMethod('card');
      component.cardOrder.set(order('processed'));
      expect(component.cardOrderApproved()).toBe(true);
      expect(component.canConfirm()).toBe(true);
    });

    it('tras processed auto-confirma si no hay bloqueos', () => {
      const confirmSpy = vi.spyOn(component, 'confirm').mockImplementation(() => undefined);
      component.selectPaymentMethod('card');
      component.cardOrder.set(order('processed'));

      (component as unknown as { tryAutoConfirmAfterCard: () => void }).tryAutoConfirmAfterCard();

      expect(confirmSpy).toHaveBeenCalledOnce();
    });

    it('no auto-confirma si aún falta la aprobación o hay bloqueo', () => {
      enableTerminal();
      const confirmSpy = vi.spyOn(component, 'confirm').mockImplementation(() => undefined);
      component.selectPaymentMethod('card');
      // Sin order procesada: canConfirm es false.
      (component as unknown as { tryAutoConfirmAfterCard: () => void }).tryAutoConfirmAfterCard();

      expect(confirmSpy).not.toHaveBeenCalled();
    });

    it('el monto a la terminal es el total del ticket', () => {
      component.selectPaymentMethod('card');
      expect(component.cardChargeAmount()).toBe(100);
    });

    it('muestra la cuenta atrás de la orden mientras la terminal no cobra', () => {
      enableTerminal();
      component.selectPaymentMethod('card');
      component.startCardPayment();

      expect(component.cardCountdown()).toBe('15:00');
    });

    it('sin orden o con el cobro aprobado no hay cuenta atrás que mostrar', () => {
      expect(component.cardCountdown()).toBeNull();

      component.selectPaymentMethod('card');
      component.startCardPayment();
      component.cardOrder.set(order('processed'));

      expect(component.cardCountdown()).toBeNull();
    });
  });

  describe('tarjeta sin terminal (SPEC 74)', () => {
    it('con terminal vinculada no ofrece registrar sin orden', () => {
      enableTerminal();
      component.selectPaymentMethod('card');
      component.devices.set([{ id: 'D1', operatingMode: 'PDV' } as never]);
      component.selectedDeviceId.set('D1');
      expect(component.canRegisterWithoutTerminal()).toBe(false);
      component.registerWithoutTerminal();
      expect(component.canConfirm()).toBe(false);
    });

    it('sin terminales vinculadas permite registrar la tarjeta sin orden', () => {
      enableTerminal();
      component.selectPaymentMethod('card');
      component.devices.set([]);
      component.devicesError.set('No hay terminales');
      expect(component.canRegisterWithoutTerminal()).toBe(true);
      component.registerWithoutTerminal();
      expect(component.usePoint()).toBe(false);
      expect(component.canConfirm()).toBe(true);
    });

    it('si falla la creación de la orden permite registrar sin orden', () => {
      enableTerminal();
      TestBed.inject(MercadoPagoService).createOrder = (() =>
        throwError(() => new Error('sin red'))) as never;
      component.selectPaymentMethod('card');
      component.devices.set([{ id: 'D1', operatingMode: 'PDV' } as never]);
      component.selectedDeviceId.set('D1');
      component.startCardPayment();
      expect(component.terminalUnreachable()).toBe(true);
      expect(component.canRegisterWithoutTerminal()).toBe(true);
    });

    it('un 409 de Mercado Pago no ofrece registrar sin orden: la orden pudo crearse', () => {
      enableTerminal();
      TestBed.inject(MercadoPagoService).createOrder = (() =>
        throwError(() => new HttpErrorResponse({ status: 409 }))) as never;
      component.selectPaymentMethod('card');
      component.devices.set([{ id: 'D1', operatingMode: 'PDV' } as never]);
      component.selectedDeviceId.set('D1');
      component.startCardPayment();
      expect(component.canRegisterWithoutTerminal()).toBe(false);
    });

    it('con la orden vencida (terminal apagada) permite registrar sin orden', () => {
      enableTerminal();
      component.selectPaymentMethod('card');
      component.devices.set([{ id: 'D1', operatingMode: 'PDV' } as never]);
      component.cardOrder.set(order('expired'));
      expect(component.canRegisterWithoutTerminal()).toBe(true);
    });

    it('tras cancelar en la terminal una orden no tomada permite registrar sin orden', () => {
      enableTerminal();
      TestBed.inject(MercadoPagoService).cancelOrder = (() => of(undefined)) as never;
      component.selectPaymentMethod('card');
      component.devices.set([{ id: 'D1', operatingMode: 'PDV' } as never]);
      component.cardOrder.set(order('at_terminal'));
      expect(component.canRegisterWithoutTerminal()).toBe(false);
      component.cancelCardPayment();
      expect(component.canRegisterWithoutTerminal()).toBe(true);
    });

    it('con una orden rechazada no se salta el rechazo registrando sin orden', () => {
      enableTerminal();
      component.selectPaymentMethod('card');
      component.devices.set([]);
      component.cardOrder.set(order('failed'));
      expect(component.canRegisterWithoutTerminal()).toBe(false);
    });

    it('volver a la terminal exige otra vez la aprobación', () => {
      enableTerminal();
      component.selectPaymentMethod('card');
      component.devices.set([]);
      component.registerWithoutTerminal();
      component.useTerminal();
      expect(component.usePoint()).toBe(true);
      expect(component.canConfirm()).toBe(false);
    });
  });

  describe('mixto', () => {
    it('arranca a mitades y el efectivo se recalcula solo', () => {
      component.selectPaymentMethod('mixed');
      expect(component.cardAmountInput()).toBe(50);
      expect(component.cashDue()).toBe(50);
      expect(component.amountReceived()).toBe(50);
    });

    it('exige tarjeta aprobada **y** efectivo suficiente', () => {
      enableTerminal();
      component.selectPaymentMethod('mixed');
      expect(component.canConfirm()).toBe(false);

      component.cardOrder.set(order('processed', '50.00'));
      expect(component.canConfirm()).toBe(true);

      component.amountReceived.set(10);
      expect(component.canConfirm()).toBe(false);
    });

    it('mientras la order vive, el monto con tarjeta queda fijo', () => {
      component.selectPaymentMethod('mixed');
      component.cardOrder.set(order('at_terminal', '50.00'));
      expect(component.cardAmountLocked()).toBe(true);

      component.setCardAmount(80);
      expect(component.cardAmountInput()).toBe(50);
    });

    it('una order fallida libera el monto para repartir distinto', () => {
      component.selectPaymentMethod('mixed');
      component.cardOrder.set(order('failed', '50.00'));
      expect(component.cardAmountLocked()).toBe(false);

      component.setCardAmount(30);
      expect(component.cardAmountInput()).toBe(30);
      expect(component.cashDue()).toBe(70);
    });
  });

  describe('cambio de método', () => {
    it('con un cobro ya aprobado no deja cambiar de método', () => {
      component.selectPaymentMethod('card');
      component.cardOrder.set(order('processed'));

      component.selectPaymentMethod('cash');

      expect(component.paymentMethod()).toBe('card');
      expect(notifyError).toHaveBeenCalled();
    });

    it('con una order viva sin aprobar, cambiar de método la cancela', () => {
      const cancelOrder = vi.fn(() => of(undefined));
      TestBed.inject(MercadoPagoService).cancelOrder = cancelOrder as never;

      component.selectPaymentMethod('card');
      component.cardOrder.set(order('at_terminal'));
      component.selectPaymentMethod('cash');

      expect(cancelOrder).toHaveBeenCalledWith('o1');
      expect(component.cardOrder()).toBeNull();
      expect(component.paymentMethod()).toBe('cash');
    });

    it('si la terminal rechaza la cancelación, el método NO cambia y la order sigue a la vista', () => {
      TestBed.inject(MercadoPagoService).cancelOrder = (() =>
        throwError(() => new Error('Cancélalo desde la terminal.'))) as never;

      component.selectPaymentMethod('card');
      component.cardOrder.set(order('at_terminal'));
      component.selectPaymentMethod('cash');

      // Olvidar la order aquí dejaría un cobro vivo que el cajero ya no ve.
      expect(component.cardOrder()?.id).toBe('o1');
      expect(component.paymentMethod()).toBe('card');
      expect(notifyError).toHaveBeenCalled();
    });

    it('cerrar el diálogo con una order viva la cancela en la terminal y emite closed', () => {
      const cancelOrder = vi.fn(() => of(undefined));
      TestBed.inject(MercadoPagoService).cancelOrder = cancelOrder as never;
      const cerrado = vi.fn();
      component.closed.subscribe(cerrado);

      component.cardOrder.set(order('at_terminal'));
      component.cancel();

      expect(cancelOrder).toHaveBeenCalledWith('o1');
      expect(cerrado).toHaveBeenCalledTimes(1);
    });

    it('con la tarjeta ya cobrada no se deja cerrar: el cargo quedaría sin venta', () => {
      const cancelOrder = vi.fn(() => of(undefined));
      TestBed.inject(MercadoPagoService).cancelOrder = cancelOrder as never;
      const cerrado = vi.fn();
      component.closed.subscribe(cerrado);

      component.cardOrder.set(order('processed'));
      component.cancel();

      expect(cancelOrder).not.toHaveBeenCalled();
      expect(cerrado).not.toHaveBeenCalled();
      expect(notifyError).toHaveBeenCalled();
    });

    it('una cancelación fallida deja el botón libre para reintentar', () => {
      TestBed.inject(MercadoPagoService).cancelOrder = (() =>
        throwError(() => new Error('500'))) as never;

      component.selectPaymentMethod('card');
      component.cardOrder.set(order('at_terminal'));
      component.cancelCardPayment();

      expect(component.cancelingCard()).toBe(false);
      expect(component.cardOrder()?.id).toBe('o1');
    });
  });

  describe('receta controlada', () => {
    beforeEach(async () => {
      fixture.componentRef.setInput('cart', cart({ controlledGroup: 'II' }));
      await fixture.whenStable();
    });

    it('un grupo II exige receta, folio y retención antes de cobrar', () => {
      expect(component.needsPrescription()).toBe(true);
      expect(component.needsFolio()).toBe(true);
      expect(component.needsRetention()).toBe(true);
      expect(component.canConfirm()).toBe(false);
      expect(component.blockers().some((blocker) => blocker.id === 'prescription')).toBe(true);
    });

    it('con receta completa se libera el cobro', () => {
      component.doctorName.set('Dra. Ana Ruiz');
      component.doctorLicense.set('1234567');
      component.prescriptionFolio.set('F-001');
      component.prescriptionRetained.set(true);

      expect(component.prescriptionError()).toBeNull();
      expect(component.canConfirm()).toBe(true);
    });

    it('elegir un doctor registrado llena nombre y cédula; quitarlo los vacía', () => {
      TestBed.inject(ServiceCatalogService).providers.set([
        { id: 'd1', name: 'Dra. Ana Ruiz', license: '1234567' },
        { id: 'd2', name: 'Dr. Baja', license: '7654321', isActive: false },
      ]);
      expect(component.doctorOptions().map((doctor) => doctor.id)).toEqual(['d1']);

      component.pickDoctor('d1');
      expect(component.doctorName()).toBe('Dra. Ana Ruiz');
      expect(component.doctorLicense()).toBe('1234567');

      component.pickDoctor(null);
      expect(component.selectedDoctorId()).toBeNull();
      expect(component.doctorName()).toBe('');
      expect(component.doctorLicense()).toBe('');
    });
  });

  describe('receta completa', () => {
    const ana = { id: 'd1', name: 'Dra. Ana Ruiz', license: '191548' };
    const beto = { id: 'd2', name: 'Dr. Beto Paz', license: '7654321' };
    const servicio = (provider: typeof ana | null = null): CartLine =>
      ({
        kind: 'service',
        service: { id: 's1', name: 'Consulta', price: 60, commissionRate: 0, taxMode: 'exempt' },
        provider,
        quantity: 1,
        discountAmount: 0,
      }) as unknown as CartLine;

    async function montar(lines: CartLine[], doctors = [ana]): Promise<void> {
      TestBed.inject(ServiceCatalogService).providers.set(doctors);
      fixture.componentRef.setInput('cart', lines);
      fixture.componentRef.setInput('total', 160);
      component.amountReceived.set(160);
      await fixture.whenStable();
    }
    const casilla = () =>
      document.querySelector<HTMLInputElement>('input#prescriptionComplete')!;
    const enviada = () => {
      const sales = TestBed.inject(SaleService);
      vi.spyOn(sales, 'create').mockReturnValue(NEVER);
      const buildPayload = vi.mocked(sales.buildPayload);
      buildPayload.mockReturnValue({} as never);
      component.confirm();
      return buildPayload.mock.calls.at(-1)?.[6]?.prescription;
    };

    it('se ve en una venta sin servicios, desactivada y con la regla', async () => {
      await montar(cart());

      expect(casilla()).not.toBeNull();
      expect(casilla().disabled).toBe(true);
      expect(component.completeHintKey()).toBe('checkout.complete.needsService');
      // Aunque algo la marque, sin servicio ni viaja ni bloquea.
      component.toggleComplete(true);
      expect(component.completeActive()).toBe(false);
      expect(component.canConfirm()).toBe(true);
    });

    it('con un servicio se activa, propone al único doctor y calcula 5 % del total', async () => {
      await montar([...cart(), servicio()]);

      expect(casilla().disabled).toBe(false);
      component.toggleComplete(true);

      expect(component.selectedDoctorId()).toBe('d1');
      expect(component.completeCommission()).toBe(8);
      expect(enviada()).toMatchObject({ providerId: 'd1', doctorLicense: '191548', complete: true, commissionRate: 5 });
    });

    it('sin servicio, la venta con doctor de la lista no manda complete', async () => {
      await montar(cart());
      component.pickDoctor('d1');
      component.prescriptionComplete.set(true);

      expect(enviada()).toMatchObject({ providerId: 'd1' });
      expect(enviada()).not.toHaveProperty('complete');
    });

    it('con varios doctores propone al que realizó el servicio', async () => {
      await montar([...cart(), servicio(beto)], [ana, beto]);
      component.toggleComplete(true);
      expect(component.selectedDoctorId()).toBe('d2');
    });

    it('con varios doctores y servicio sin asignar, exige elegir antes de cobrar', async () => {
      await montar([...cart(), servicio()], [ana, beto]);
      component.toggleComplete(true);

      expect(component.selectedDoctorId()).toBeNull();
      expect(component.prescriptionPanelOpen()).toBe(true);
      expect(component.canConfirm()).toBe(false);
      component.pickDoctor('d1');
      expect(component.canConfirm()).toBe(true);
    });

    it('un doctor sin cédula detiene el cobro en vez de perder la comisión', async () => {
      await montar([...cart(), servicio()], [{ ...ana, license: '' }]);
      component.toggleComplete(true);
      expect(component.canConfirm()).toBe(false);
      component.toggleComplete(false);
      expect(component.canConfirm()).toBe(true);
    });

    it('completar la cédula que falta conserva al doctor; cambiar la que tiene lo suelta', async () => {
      await montar([...cart(), servicio()], [{ ...ana, license: '' }]);
      component.toggleComplete(true);
      for (const parcial of ['1', '12345', '191548']) {
        component.editLicense(parcial);
      }
      expect(component.canConfirm()).toBe(true);
      expect(enviada()).toMatchObject({ providerId: 'd1', doctorLicense: '191548', complete: true });

      component.submitting.set(false);
      await montar([...cart(), servicio()], [ana]);
      component.pickDoctor('d1');
      component.editLicense('1915480');
      expect(component.selectedDoctorId()).toBeNull();
    });

    it('desmarcar quita al doctor que puso la casilla, no al que eligió el cajero', async () => {
      await montar([...cart(), servicio()]);
      component.toggleComplete(true);
      component.toggleComplete(false);
      expect(component.selectedDoctorId()).toBeNull();
      expect(enviada()).toBeNull();

      component.submitting.set(false);
      component.pickDoctor('d1');
      component.toggleComplete(true);
      component.toggleComplete(false);
      expect(component.selectedDoctorId()).toBe('d1');
    });

    it('usa la tasa del doctor, incluido un 0', async () => {
      const con = (prescriptionCommissionRate: number) => [{ ...ana, prescriptionCommissionRate }];
      await montar([...cart(), servicio()], con(10));
      component.toggleComplete(true);
      expect(component.completeCommission()).toBe(16);
      await montar([...cart(), servicio()], con(0));
      expect(component.completeCommission()).toBe(0);
    });
  });

  describe('facturación', () => {
    it('exige RFC de 12–13 y razón social cuando se factura', () => {
      component.requiresInvoice.set(true);
      expect(component.billingOk()).toBe(false);
      expect(component.canConfirm()).toBe(false);

      component.billingRfc.set('XAXX010101000');
      component.billingName.set('Público en general');
      expect(component.billingOk()).toBe(true);
      expect(component.canConfirm()).toBe(true);
    });
  });

  it('isBlocked y blockerDescribedBy señalan el campo a corregir', () => {
    component.amountReceived.set(0);
    expect(component.isBlocked('cash')).toBe(true);
    expect(component.blockerDescribedBy('cash')).toBe('checkout-blocker-cash');
    expect(component.blockerDescribedBy('billing')).toBeNull();
  });
  /**
   * Una promo del ticket cerró antes de registrar la venta: la detecta el propio
   * cobro (venció o el pull de cada hora trajo su baja) o la rechaza el backend
   * en línea. En ambos casos la venta **no** se registra y se avisa a la
   * pantalla de venta para que recalcule.
   */
  describe('promoción cerrada al cobrar', () => {
    const conPromo = (): CartLine[] => [
      {
        kind: 'product',
        product: product(),
        quantity: 2,
        discountAmount: 50,
        promotion: { id: 'promo-1', name: '2x1', discountAmount: 50 },
      },
    ];
    const promo2x1 = {
      id: 'promo-1',
      name: '2x1',
      rule: { type: 'nxm' as const, buy: 2, pay: 1 },
      productIds: ['p1'],
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: null,
      isActive: true,
    };

    function montar(lines: CartLine[]): void {
      fixture.componentRef.setInput('cart', lines);
      fixture.componentRef.setInput('total', 50);
      component.amountReceived.set(50);
    }

    it('si la promo aplicada ya cerró, no registra la venta y avisa', () => {
      TestBed.inject(PromoService).setPromotions([]);
      const create = vi.spyOn(TestBed.inject(SaleService), 'create');
      const avisos: string[] = [];
      component.promotionClosed.subscribe((name) => avisos.push(name));
      montar(conPromo());

      component.confirm();

      expect(avisos).toEqual(['2x1']);
      expect(create).not.toHaveBeenCalled();
      expect(component.submitting()).toBe(false);
    });

    it('con la promo vigente cobra normal', () => {
      TestBed.inject(PromoService).setPromotions([promo2x1]);
      const create = vi.spyOn(TestBed.inject(SaleService), 'create');
      const avisos: string[] = [];
      component.promotionClosed.subscribe((name) => avisos.push(name));
      montar(conPromo());

      component.confirm();

      expect(create).toHaveBeenCalledTimes(1);
      expect(avisos).toEqual([]);
    });

    it('el rechazo en línea del backend se convierte en aviso, no en error suelto', () => {
      TestBed.inject(PromoService).setPromotions([promo2x1]);
      vi.spyOn(TestBed.inject(SaleService), 'create').mockReturnValue(
        throwError(
          () =>
            new HttpErrorResponse({
              status: 400,
              error: { error: { message: 'La promoción "2x1" no está vigente' } },
            }),
        ),
      );
      const avisos: string[] = [];
      component.promotionClosed.subscribe((name) => avisos.push(name));
      const completadas = vi.fn();
      component.completed.subscribe(completadas);
      montar(conPromo());

      component.confirm();

      expect(avisos).toEqual(['2x1']);
      expect(notifyError).not.toHaveBeenCalled();
      expect(completadas).not.toHaveBeenCalled();
      expect(component.submitting()).toBe(false);
    });

    it('con la tarjeta ya cobrada en la terminal registra la venta aunque la promo cerrara', () => {
      enableTerminal();
      TestBed.inject(PromoService).setPromotions([]);
      const create = vi.spyOn(TestBed.inject(SaleService), 'create');
      const avisos: string[] = [];
      component.promotionClosed.subscribe((name) => avisos.push(name));
      fixture.componentRef.setInput('cart', conPromo());
      fixture.componentRef.setInput('total', 50);
      component.paymentMethod.set('card');
      component.cardOrder.set(order('processed', '50.00'));

      component.confirm();

      // El cliente ya pagó ese monto: no registrar la venta dejaría el cargo huérfano.
      expect(create).toHaveBeenCalledTimes(1);
      expect(avisos).toEqual([]);
    });
  });

  /** Cupones (SPEC 47): el cobro manda el código y el descuento de venta. */
  describe('cupón', () => {
    const cupon = {
      id: 'VENTA20',
      code: 'VENTA20',
      name: 'Veinte',
      scope: 'sale' as const,
      productIds: [],
      discount: { type: 'amount' as const, amount: 20 },
      minPurchase: null,
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: null,
      maxUses: null,
      usedCount: 0,
      isActive: true,
    };

    function montar(endsAt: string | null = null): void {
      fixture.componentRef.setInput('coupon', { ...cupon, endsAt });
      fixture.componentRef.setInput('couponSummary', { code: 'VENTA20', name: 'Veinte', scope: 'sale', discountAmount: 20 });
      fixture.componentRef.setInput('saleDiscountAmount', 20);
      fixture.componentRef.setInput('discountTotal', 20);
      fixture.componentRef.setInput('total', 80);
      component.amountReceived.set(80);
    }

    it('manda saleDiscountAmount, couponCode y el resumen para el ticket', () => {
      const saleService = TestBed.inject(SaleService);
      const build = vi.spyOn(saleService, 'buildPayload');
      const create = vi.spyOn(saleService, 'create');
      montar();

      component.confirm();

      expect(build.mock.calls[0][1]).toBe(20);
      expect(build.mock.calls[0][6]).toMatchObject({ couponCode: 'VENTA20' });
      expect(create.mock.calls[0][3]).toEqual({ code: 'VENTA20', name: 'Veinte', scope: 'sale', discountAmount: 20 });
    });

    it('el desglose fiscal del cobro ya descuenta el cupón de venta', () => {
      montar();
      expect(component.taxSummary().total).toBe(80);
    });

    it('si el cupón venció con el cobro abierto, no registra y avisa a la venta', () => {
      const create = vi.spyOn(TestBed.inject(SaleService), 'create');
      const avisos: string[] = [];
      component.couponExpired.subscribe((message) => avisos.push(message));
      montar(new Date(Date.now() - 1000).toISOString());

      component.confirm();

      expect(avisos).toEqual(['El cupón VENTA20 ya venció.']);
      expect(create).not.toHaveBeenCalled();
    });

    it('muestra el cupón en el resumen del cobro', () => {
      montar();
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="checkout-coupon"]')?.textContent).toContain(
        'Cupón VENTA20',
      );
    });
  });
});
