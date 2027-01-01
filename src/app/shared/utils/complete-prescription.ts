import { Sale, ServiceProvider } from '../models';
import { fromCents, toCents } from './money';

/**
 * Receta completa: comisión del médico sobre el **total de la venta**, solo si
 * la venta lleva al menos un servicio. Espejo de `prescriptionCommissionFor`
 * (`backend-farma-jyv/functions/src/services/sales.service.ts`), que es quien
 * decide lo que se paga: esto es la vista previa del cobro y el reporte local.
 */
export const DEFAULT_PRESCRIPTION_COMMISSION_RATE = 5;

export function prescriptionRateOf(
  provider: Pick<ServiceProvider, 'prescriptionCommissionRate'> | null | undefined,
): number {
  return provider?.prescriptionCommissionRate ?? DEFAULT_PRESCRIPTION_COMMISSION_RATE;
}

export function prescriptionCommissionAmount(total: number, rate: number): number {
  // Primero centavos enteros, como el backend: `4.1 * 100` pierde un centavo.
  return fromCents(Math.round((toCents(total) * rate) / 100));
}

/** Comisión por receta completa de una venta local, o `null` si no le toca. */
export function salePrescriptionCommission(
  sale: Pick<Sale, 'prescription' | 'servicesTotal' | 'total' | 'items'>,
  rateFor: (providerId: string) => number,
): { providerId: string; providerName: string; base: number; amount: number } | null {
  const prescription = sale.prescription;
  const hasServices = sale.items.some((item) => item.kind === 'service');
  if (!prescription?.complete || !prescription.providerId || !hasServices || sale.total <= 0) {
    return null;
  }
  return {
    providerId: prescription.providerId,
    providerName: prescription.doctorName,
    base: sale.total,
    amount: prescriptionCommissionAmount(
      sale.total,
      // La tasa con que se cobró; las ventas de antes no la guardaron.
      prescription.commissionRate ?? rateFor(prescription.providerId),
    ),
  };
}
