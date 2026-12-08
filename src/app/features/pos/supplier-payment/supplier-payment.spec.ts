import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { MessageService } from 'primeng/api';
import { providePrimeNG } from 'primeng/config';
import { of } from 'rxjs';
import { Mock, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from '../../../core/auth/auth.service';
import { NotificationService } from '../../../core/notifications/notification.service';
import { CashMovementService } from '../services/cash-movement.service';
import { CashSessionService } from '../services/cash-session.service';
import { InvoiceOption, InvoiceService } from '../services/invoice.service';
import { SupplierService } from '../services/supplier.service';
import { SupplierPaymentScreen } from './supplier-payment';

const factura = (balance: number): InvoiceOption => ({
  id: 'fac-1',
  invoiceNumber: 'A-100',
  supplierId: 's-1',
  invoiceDate: new Date('2026-11-01T12:00:00Z'),
  balance,
});

describe('SupplierPaymentScreen (SPEC 72)', () => {
  let component: SupplierPaymentScreen;
  let listOptions: Mock;
  let createSupplierPayment: Mock;
  let flushQueue: Mock;
  let notifyError: Mock;

  beforeEach(() => {
    listOptions = vi.fn(() => of([factura(300)]));
    createSupplierPayment = vi.fn(() => of({ id: 'mov-1' }));
    flushQueue = vi.fn();
    notifyError = vi.fn();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        providePrimeNG({}),
        MessageService,
        { provide: InvoiceService, useValue: { listOptions } },
        {
          provide: SupplierService,
          useValue: { list: () => of({ items: [{ id: 's-1', name: 'Dist', isActive: false }] }) },
        },
        { provide: CashMovementService, useValue: { createSupplierPayment, flushQueue } },
        {
          provide: CashSessionService,
          useValue: {
            isOpen: signal(true),
            current: signal({ id: 'local-1', remoteId: 'remoto-1' }),
            refreshCurrent: () => of(null),
          },
        },
        {
          provide: AuthService,
          useValue: { user: () => ({ uid: 'cajero' }), profile: () => ({ email: 'c@x.mx' }) },
        },
        { provide: NotificationService, useValue: { success: vi.fn(), error: notifyError } },
        { provide: Router, useValue: { navigate: vi.fn() } },
      ],
    });
    component = TestBed.createComponent(SupplierPaymentScreen).componentInstance;
    component.form.controls.supplierId.setValue('s-1');
    component.selectInvoice(component.invoices()[0]);
  });

  it('propone el saldo completo y guarda el pago local con llave', () => {
    expect(component.amount()).toBe(300);
    component.confirm();

    expect(createSupplierPayment).toHaveBeenCalledWith('local-1', expect.objectContaining({
      invoiceId: 'fac-1',
      invoiceFolio: 'A-100',
      supplierName: 'Dist',
      paymentMethod: 'cash',
      amount: 300,
      createdBy: 'cajero',
    }));
    expect(createSupplierPayment.mock.calls[0][1].idempotencyKey).toMatch(/^spay-/);
    expect(flushQueue).toHaveBeenCalled();
  });

  it('ofrece los proveedores de las facturas con saldo, aunque estén inactivos', () => {
    expect(component.supplierOptions()).toEqual([{ label: 'Dist', value: 's-1' }]);
  });

  it('cambiar de proveedor descarta la factura y el monto', () => {
    component.form.controls.supplierId.setValue('s-2');
    expect(component.invoiceId()).toBeNull();
    expect(component.amount()).toBeNull();
  });

  it('pagada la última factura del proveedor, deja de estar elegido', () => {
    listOptions.mockReturnValueOnce(of([factura(300)])).mockReturnValueOnce(of([]));
    component.confirm();
    expect(createSupplierPayment).toHaveBeenCalled();
    expect(component.supplierId()).toBeNull();
  });

  it('no deja pagar más del saldo', () => {
    component.form.controls.amount.setValue(301);
    expect(component.blockers()).toContain('supplierPayment.overBalance');
    expect(component.canSubmit()).toBe(false);
  });

  it('si otra caja abonó, al confirmar relee el saldo y no guarda', () => {
    listOptions.mockReturnValue(of([factura(100)]));
    component.confirm();

    expect(createSupplierPayment).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalled();
  });
});
