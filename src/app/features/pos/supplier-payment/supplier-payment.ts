import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import { ButtonModule } from 'primeng/button';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { catchError, finalize, of, switchMap } from 'rxjs';

import { getApiErrorMessage } from '../../../core/api/api.utils';
import { AuthService } from '../../../core/auth/auth.service';
import { NotificationService } from '../../../core/notifications/notification.service';
import { Supplier } from '../../../shared/models';
import { CashMovementService } from '../services/cash-movement.service';
import { CashSessionService } from '../services/cash-session.service';
import { InvoiceOption, InvoiceService } from '../services/invoice.service';
import { SupplierService } from '../services/supplier.service';

type Method = 'cash' | 'card';

/** Un centavo de tolerancia, igual que el backend. */
const CENT = 0.01;

/**
 * Pagar a proveedor (SPEC 72): el cajero elige proveedor, factura con saldo,
 * método y monto. El pago se guarda local (SQLite) y la cola lo sube a
 * `POST /invoices/:id/payments` con su llave: en efectivo baja el esperado del
 * turno aunque no haya red. Listar las facturas sí necesita red.
 */
@Component({
  selector: 'app-supplier-payment',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DatePipe,
    DecimalPipe,
    ReactiveFormsModule,
    TranslatePipe,
    ButtonModule,
    InputNumberModule,
    InputTextModule,
    SelectModule,
  ],
  templateUrl: './supplier-payment.html',
})
export class SupplierPaymentScreen {
  private readonly suppliersService = inject(SupplierService);
  private readonly invoicesService = inject(InvoiceService);
  private readonly cashMovementService = inject(CashMovementService);
  private readonly cashSessionService = inject(CashSessionService);
  private readonly authService = inject(AuthService);
  private readonly notifications = inject(NotificationService);
  private readonly translate = inject(TranslateService);
  private readonly router = inject(Router);

  readonly cashSessionOpen = this.cashSessionService.isOpen;
  readonly suppliers = signal<Supplier[]>([]);
  readonly options = signal<InvoiceOption[]>([]);
  readonly loading = signal(false);
  readonly loadError = signal('');
  readonly saving = signal(false);

  readonly form = new FormGroup({
    supplierId: new FormControl<string | null>(null),
    invoiceId: new FormControl<string | null>(null),
    method: new FormControl<Method>('cash', { nonNullable: true }),
    amount: new FormControl<number | null>(null),
    reference: new FormControl('', { nonNullable: true }),
  });

  /** Valor del formulario como signal: los `computed` de abajo dependen de él. */
  private readonly value = toSignal(this.form.valueChanges, {
    initialValue: this.form.getRawValue(),
  });

  readonly supplierId = computed(() => this.value().supplierId ?? null);
  readonly invoiceId = computed(() => this.value().invoiceId ?? null);
  readonly method = computed(() => this.value().method ?? 'cash');
  readonly amount = computed(() => this.value().amount ?? null);

  /** Facturas con saldo del proveedor elegido, de la más vieja a la más nueva. */
  readonly invoices = computed(() =>
    this.options()
      .filter((option) => option.supplierId === this.supplierId())
      .sort((a, b) => a.invoiceDate.getTime() - b.invoiceDate.getTime()),
  );

  readonly selected = computed(
    () => this.invoices().find((option) => option.id === this.invoiceId()) ?? null,
  );

  /**
   * Proveedores **con facturas con saldo**, activos o no: una factura de un
   * proveedor dado de baja también se paga. El nombre sale del catálogo
   * completo; sin él (sin red o sin permiso) se muestra el id.
   */
  readonly supplierOptions = computed(() => {
    const names = new Map(this.suppliers().map((supplier) => [supplier.id, supplier.name]));
    return [...new Set(this.options().map((option) => option.supplierId))]
      .map((id) => ({ label: names.get(id) ?? id, value: id }))
      .sort((a, b) => a.label.localeCompare(b.label));
  });

  /** Llaves de i18n de lo que impide confirmar. */
  readonly blockers = computed<string[]>(() => {
    const reasons: string[] = [];
    if (!this.cashSessionOpen()) {
      reasons.push('supplierPayment.noSession');
    }
    const selected = this.selected();
    if (!selected) {
      reasons.push('supplierPayment.noInvoice');
    }
    const amount = this.amount() ?? 0;
    if (amount <= 0) {
      reasons.push('supplierPayment.noAmount');
    } else if (selected && amount > selected.balance + CENT) {
      reasons.push('supplierPayment.overBalance');
    }
    return reasons;
  });

  readonly canSubmit = computed(() => !this.saving() && this.blockers().length === 0);

  constructor() {
    this.cashSessionService
      .refreshCurrent(this.authService.user()?.uid ?? '')
      .pipe(catchError(() => of(null)))
      .subscribe();
    this.suppliersService
      .list({ activeOnly: false, limit: 100 })
      .pipe(catchError(() => of({ items: [] as Supplier[] })))
      .subscribe(({ items }) => this.suppliers.set(items));
    // Cambiar de proveedor descarta la factura y el monto elegidos.
    this.form.controls.supplierId.valueChanges.subscribe(() =>
      this.form.patchValue({ invoiceId: null, amount: null }),
    );
    this.loadOptions();
  }

  private loadOptions(): void {
    this.loading.set(true);
    this.loadError.set('');
    this.invoicesService
      .listOptions()
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: (options) => {
          this.options.set(options);
          // Pagada su última factura, el proveedor sale del selector: no se queda elegido.
          const supplierId = this.form.controls.supplierId.value;
          if (supplierId && !options.some((option) => option.supplierId === supplierId)) {
            this.form.controls.supplierId.setValue(null);
          }
        },
        error: (error: unknown) => this.loadError.set(getApiErrorMessage(error)),
      });
  }

  selectInvoice(option: InvoiceOption): void {
    // Por omisión se paga el saldo completo; el cajero puede bajarlo (abono parcial).
    this.form.patchValue({ invoiceId: option.id, amount: option.balance });
  }

  setMethod(method: Method): void {
    this.form.controls.method.setValue(method);
  }

  /**
   * El saldo se vuelve a leer al confirmar (otra caja pudo pagarla). Sin red se
   * usa el que ya se leyó: si al subir excede, el servidor lo deja como no
   * conciliado en vez de perderlo.
   */
  confirm(): void {
    if (!this.canSubmit()) {
      return;
    }
    this.saving.set(true);
    this.invoicesService
      .listOptions()
      .pipe(
        catchError(() => of(null)),
        switchMap((fresh) => {
          if (fresh) {
            this.options.set(fresh);
          }
          const selected = this.selected();
          const amount = this.amount() ?? 0;
          if (!selected) {
            throw new Error(this.translate.instant('supplierPayment.alreadyPaid') as string);
          }
          if (amount > selected.balance + CENT) {
            throw new Error(
              this.translate.instant('supplierPayment.balanceChanged', {
                balance: selected.balance.toFixed(2),
              }) as string,
            );
          }
          const session = this.cashSessionService.current();
          const user = this.authService.user();
          if (!session || !user) {
            throw new Error(this.translate.instant('supplierPayment.noSession') as string);
          }
          const supplier = this.suppliers().find((item) => item.id === selected.supplierId);
          return this.cashMovementService.createSupplierPayment(session.id, {
            invoiceId: selected.id,
            invoiceFolio: selected.invoiceNumber,
            supplierName: supplier?.name ?? '',
            paymentMethod: this.method(),
            amount,
            reference: this.form.controls.reference.value.trim() || undefined,
            idempotencyKey: `spay-${crypto.randomUUID()}`,
            createdBy: user.uid,
            createdByLabel: this.authService.profile()?.email ?? undefined,
          });
        }),
        finalize(() => this.saving.set(false)),
      )
      .subscribe({
        next: () => {
          this.notifications.success(this.translate.instant('supplierPayment.saved') as string);
          this.cashMovementService.flushQueue();
          this.form.patchValue({ invoiceId: null, amount: null, reference: '' });
          this.loadOptions();
        },
        error: (error: unknown) =>
          this.notifications.error(
            error instanceof Error ? error.message : getApiErrorMessage(error),
          ),
      });
  }

  cancel(): void {
    void this.router.navigate(['/pos']);
  }
}
