import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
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
    FormsModule,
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

  readonly supplierId = signal<string | null>(null);
  readonly invoiceId = signal<string | null>(null);
  readonly method = signal<Method>('cash');
  readonly amount = signal<number | null>(null);
  readonly reference = signal('');

  /** Facturas con saldo del proveedor elegido, de la más vieja a la más nueva. */
  readonly invoices = computed(() =>
    this.options()
      .filter((option) => option.supplierId === this.supplierId())
      .sort((a, b) => a.invoiceDate.getTime() - b.invoiceDate.getTime()),
  );

  readonly selected = computed(
    () => this.invoices().find((option) => option.id === this.invoiceId()) ?? null,
  );

  readonly supplierOptions = computed(() =>
    this.suppliers().map((supplier) => ({ label: supplier.name, value: supplier.id })),
  );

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
      .listActive()
      .pipe(catchError(() => of([] as Supplier[])))
      .subscribe((suppliers) => this.suppliers.set(suppliers));
    this.loadOptions();
  }

  private loadOptions(): void {
    this.loading.set(true);
    this.loadError.set('');
    this.invoicesService
      .listOptions()
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: (options) => this.options.set(options),
        error: (error: unknown) => this.loadError.set(getApiErrorMessage(error)),
      });
  }

  selectSupplier(id: string | null): void {
    this.supplierId.set(id);
    this.invoiceId.set(null);
    this.amount.set(null);
  }

  selectInvoice(option: InvoiceOption): void {
    this.invoiceId.set(option.id);
    // Por omisión se paga el saldo completo; el cajero puede bajarlo (abono parcial).
    this.amount.set(option.balance);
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
            reference: this.reference().trim() || undefined,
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
          this.invoiceId.set(null);
          this.amount.set(null);
          this.reference.set('');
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
