import { Injectable, Injector, inject, signal } from '@angular/core';

import { AuthService } from '../auth/auth.service';
import { SaleService } from '../../features/pos/services/sale.service';
import { BlockedSyncRecord, CatalogConflictChoice } from '../electron/window.d';
import { pushOwnerFilter } from './push-owner';
import { blockedCodeOf } from './sync-diagnosis';

/**
 * Registros que el servidor rechazó al sincronizar (ventas, gastos, turnos,
 * lotes de entrada de stock y productos del catálogo).
 *
 * Un rechazo (4xx) no se reintenta solo, a propósito: turno cerrado, sin stock o
 * precio cambiado no se arreglan reintentando. El problema era que tampoco se
 * mostraban en ninguna parte — ni como pendientes ni como bloqueados —, así que
 * una venta ya cobrada podía llevar días sin llegar al servidor sin que nadie se
 * enterara. Esto solo los hace visibles; decidir qué hacer sigue siendo del
 * cajero o del admin.
 */
@Injectable({ providedIn: 'root' })
export class BlockedSyncService {
  private readonly auth = inject(AuthService);
  /**
   * `SaleService` se pide al descartar, no al construir: su constructor lee la
   * cola de la caja y el panel no necesita eso para listar los rechazados.
   */
  private readonly injector = inject(Injector);

  readonly records = signal<BlockedSyncRecord[]>([]);
  readonly count = signal(0);

  /** Relee las cinco fuentes. Silencioso ante fallo: es un indicador, no una operación. */
  async refresh(): Promise<void> {
    const api = window.electronAPI;
    if (!api) {
      return;
    }
    try {
      const [sales, movements, sessions, stockEntries, products] = await Promise.all([
        api.sales.listBlocked(pushOwnerFilter(this.auth)),
        api.cashMovements.listBlocked(),
        api.cashSessions.listBlocked(),
        api.catalog.listBlockedStockEntries(),
        api.catalog.listBlockedProducts(),
      ]);
      const all = [...sales, ...movements, ...sessions, ...stockEntries, ...products].sort(
        (a, b) => new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime(),
      );
      this.records.set(all);
      this.count.set(all.length);
    } catch {
      // Se deja el valor anterior: un IPC caído no debe borrar el aviso.
    }
  }

  /**
   * Se corrigen los gastos y los productos del catálogo (en su propia pantalla):
   * una venta ya cobrada no se edita (se descarta y se vuelve a registrar), y un
   * turno o un lote tampoco.
   */
  canFix(record: BlockedSyncRecord): boolean {
    return record.kind === 'cashMovement' || record.kind === 'product';
  }

  /**
   * Un producto cuyo PATCH chocó con un cambio del panel (409 `CATALOG_CONFLICT`,
   * SPEC 56) se resuelve con "Usar el del panel" o "Forzar el mío", no con
   * "Reintentar": reintentar igual volvería a chocar.
   */
  canResolveConflict(record: BlockedSyncRecord): boolean {
    return record.kind === 'product' && Boolean(record.conflict);
  }

  /** Aplica la elección y relee la lista; quien llama empuja después. */
  async resolveConflict(record: BlockedSyncRecord, choice: CatalogConflictChoice): Promise<void> {
    const api = window.electronAPI;
    if (!api || !this.canResolveConflict(record)) {
      return;
    }
    await api.catalog.resolveCatalogConflict(record.id, choice);
    await this.refresh();
  }

  /**
   * Una entrada que el servidor avisó como posible factura recapturada (409
   * `ENTRY_POSSIBLE_DUPLICATE`, SPEC 58) se resuelve con "Sí, es otra partida" o
   * "Descartar", no con "Reintentar": reintentar sin confirmar volvería a chocar.
   */
  isPossibleDuplicate(record: BlockedSyncRecord): boolean {
    return record.kind === 'stockEntry' && blockedCodeOf(record) === 'entrada-posible-duplicada';
  }

  /** "Sí, es otra partida": vuelve a la cola con `confirmDuplicate`; quien llama empuja después. */
  async confirmDuplicate(record: BlockedSyncRecord): Promise<void> {
    const api = window.electronAPI;
    if (!api || !this.isPossibleDuplicate(record)) {
      return;
    }
    await api.catalog.confirmDuplicateStockEntry(record.id);
    await this.refresh();
  }

  /**
   * "Arreglar" solo tiene sentido en una venta que espera a algo **local** (su
   * turno o un producto sin `remoteId`). Un rechazo del servidor sin
   * bloqueadores se resuelve con "Reintentar" tras corregir la causa.
   */
  canRepair(record: BlockedSyncRecord): boolean {
    return record.kind === 'sale' && (record.blockers?.length ?? 0) > 0;
  }

  /**
   * "Mandar a conciliación" es el último recurso, para cuando "Arreglar" ya
   * falló y el bloqueador no tiene arreglo desde la caja: un turno cuya alta el
   * servidor rechazó (tiene error y nunca tendrá `remoteId`) o un producto que
   * ni existe en local. Así el dinero cobrado queda registrado en el servidor.
   */
  canSendToUnreconciled(record: BlockedSyncRecord, fixFailed: boolean): boolean {
    if (!fixFailed || record.kind !== 'sale') {
      return false;
    }
    return (record.blockers ?? []).some(
      (blocker) =>
        (blocker.kind === 'cashSession' && blocker.error !== null && blocker.remoteId === null) ||
        blocker.missingLocally,
    );
  }

  /**
   * Un turno no se borra: sus gastos y ventas cuelgan de él y quedarían
   * huérfanos. Para ese caso la salida es corregir la causa y reintentar.
   */
  canDiscard(record: BlockedSyncRecord): boolean {
    if (record.kind === 'saleVoid') {
      // La venta ya está en el servidor: no hay nada que descartar, hay que anularla allá.
      return false;
    }
    if (record.kind === 'sale') {
      // Descartar una venta cobrada la saca del efectivo esperado y del libro de
      // control sin dejar rastro: igual que en la cola normal, solo el admin.
      return this.auth.isAdmin();
    }
    if (record.kind === 'stockEntry') {
      // Quita piezas del stock local sin dejar rastro: como una venta, solo el admin.
      // Excepción (SPEC 58): ante una posible factura recapturada "Descartar" es
      // una de las dos respuestas que se le piden a quien capturó, y lo que quita
      // es justo la mercancía contada dos veces; el servidor ya tiene la original.
      return this.auth.isAdmin() || this.isPossibleDuplicate(record);
    }
    // Un producto no se descarta: ventas y lotes locales cuelgan de él. Un abono
    // a proveedor a medias tampoco (SPEC 72): pudo registrarse en el servidor.
    return record.kind === 'cashMovement' && record.diagnosis?.code !== 'abono-a-medias';
  }

  /**
   * Una anulación que el servidor rechazó (SPEC 62) la reintenta un **admin**,
   * desde su sesión: el rechazo casi siempre es de permiso (turno ajeno o cerrado,
   * anular no es del cajero) y con la sesión del cajero se volvería a rechazar.
   */
  canRetry(record: BlockedSyncRecord): boolean {
    return record.kind !== 'saleVoid' || this.auth.isAdmin();
  }

  /** El cajero no puede resolver la anulación rechazada: "Pedir a un admin". */
  needsAdmin(record: BlockedSyncRecord): boolean {
    return record.kind === 'saleVoid' && !this.auth.isAdmin();
  }

  /** Descartar una venta exige motivo (SPEC 62); el resto se confirma sin él. */
  needsDiscardReason(record: BlockedSyncRecord): boolean {
    return record.kind === 'sale';
  }

  /**
   * Retira el registro **de este equipo**. Solo para lo que nunca llegó al
   * servidor: la venta repone el stock que había descontado (descarte lógico con
   * motivo y rastro, SPEC 62); el gasto solo deja de restar del efectivo esperado.
   */
  async discard(record: BlockedSyncRecord, reason = ''): Promise<void> {
    const api = window.electronAPI;
    if (!api || !this.canDiscard(record)) {
      return;
    }
    if (record.kind === 'sale') {
      await this.injector.get(SaleService).discardSale(record.id, reason);
    } else if (record.kind === 'stockEntry') {
      await api.catalog.discardStockEntry(record.id);
    } else {
      await api.cashMovements.discard(record.id);
    }
    await this.refresh();
  }

  /**
   * Devuelve el registro a la cola normal. Se usa **después** de corregir la
   * causa (reabrir turno, reponer stock); la llave de idempotencia es la misma,
   * así que si el intento anterior sí llegó, el backend no lo duplica.
   */
  async retry(record: BlockedSyncRecord): Promise<void> {
    const api = window.electronAPI;
    if (!api) {
      return;
    }
    if (record.kind === 'sale') {
      await api.sales.clearPushError(record.id);
    } else if (record.kind === 'saleVoid') {
      if (!this.canRetry(record)) {
        return;
      }
      await api.sales.clearVoidError(record.id);
    } else if (record.kind === 'cashMovement') {
      await api.cashMovements.clearPushError(record.id);
    } else if (record.kind === 'stockEntry') {
      await api.catalog.clearStockEntryPushError(record.id);
    } else if (record.kind === 'product') {
      await api.catalog.clearCatalogPushError(record.id);
    } else {
      await api.cashSessions.clearPushError(record.id);
    }
    await this.refresh();
  }
}
