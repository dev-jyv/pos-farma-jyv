const { diagnoseReason } = require('./blocked-diagnosis');

/**
 * Ciclos de sync que una venta puede esperar a que su producto suba antes de
 * mandarla a revisión manual. Con los tres horarios fijos del día, son ~2 días.
 */
const MAX_RESOLVE_ATTEMPTS = 6;

const { blockersForPayload, describeBlockers, looksLikeLocalId, looksLikeRemoteId } = require('./sale-blockers');
const syncLog = require('./sync-log');

/**
 * Texto del bloqueo por espera **anterior** a los mensajes específicos. Las
 * cajas en producción tienen ventas con este texto: el healing lo reconoce para
 * reescribirlo con el bloqueador concreto o desbloquearlas.
 */
const LEGACY_WAIT_MESSAGE = 'espera a que su turno o alguno de sus productos';

/** Motivo de una anulación o de un descarte (SPEC 62): de 5 a 300 caracteres. */
const REASON_MIN_LENGTH = 5;
const REASON_MAX_LENGTH = 300;

/** Motivo recortado y acotado; `null` si no hay texto. */
function normalizeReason(reason) {
  if (typeof reason !== 'string') {
    return null;
  }
  const trimmed = reason.trim();
  return trimmed ? trimmed.slice(0, REASON_MAX_LENGTH) : null;
}

/**
 * Partidas que mueven inventario. **La regla de "los servicios no tocan stock"
 * vive solo aquí**: `createLocal`, `voidLocal`, `discard` y
 * `resolvePayloadProductIds` la consultan, ninguna la reimplementa.
 * `kind` ausente = partida anterior a los servicios = producto.
 */
function productItemsOf(items) {
  return (items ?? []).filter((item) => (item.kind ?? 'product') === 'product');
}

/**
 * Venta por caja (SPEC 46): `{ type: 'box', boxes, piecesPerBox, boxPrice }` o
 * `null`. Acepta el objeto (lo manda el renderer) o el JSON guardado.
 */
function parseSaleUnit(value) {
  let unit = value;
  if (typeof value === 'string') {
    try {
      unit = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!unit || unit.type !== 'box') {
    return null;
  }
  const boxes = Number(unit.boxes);
  const piecesPerBox = Number(unit.piecesPerBox);
  if (!Number.isInteger(boxes) || boxes < 1 || !Number.isInteger(piecesPerBox) || piecesPerBox < 2) {
    return null;
  }
  return { type: 'box', boxes, piecesPerBox, boxPrice: Number(unit.boxPrice) };
}

/**
 * Piezas que mueve la partida. Con caja se derivan de `boxes × piecesPerBox`
 * y no del `quantity` que mande el renderer: el stock local se cuenta en piezas
 * (como el FEFO del servidor) y una partida por caja jamás puede descontar
 * "2" cuando se llevó 2 cajas de 10.
 */
function piecesOf(item) {
  const unit = parseSaleUnit(item.saleUnit);
  return unit ? unit.boxes * unit.piecesPerBox : item.quantity;
}

function toSaleDto(row) {
  return {
    id: row.id,
    remoteId: row.remoteId ?? null,
    // El real cuando ya existe; `localFolio` es el que se imprimió en el ticket y
    // sigue siendo lo que el cliente trae en la mano.
    folio: row.remoteFolio ?? row.folio,
    localFolio: row.folio,
    remoteFolio: row.remoteFolio ?? null,
    pendingPush: row.pendingPush,
    pushError: row.pushError ?? null,
    items: (row.items ?? []).map((item) => ({
      kind: item.kind ?? 'product',
      productId: item.productId ?? undefined,
      serviceId: item.serviceId ?? undefined,
      providerId: item.providerId ?? undefined,
      providerName: item.providerName ?? undefined,
      commissionRate: item.commissionRate ?? undefined,
      commissionAmount: item.commissionAmount ?? undefined,
      productName: item.productName,
      unitPrice: item.unitPrice,
      discountAmount: item.discountAmount,
      quantity: item.quantity,
      subtotal: item.subtotal,
      saleDiscountShare: item.saleDiscountShare ?? undefined,
      netAmount: item.netAmount ?? undefined,
      taxes: item.taxesJson ? JSON.parse(item.taxesJson) : undefined,
      promotionId: item.promotionId ?? undefined,
      promotionName: item.promotionName ?? undefined,
      promotionDiscount: item.promotionDiscount ?? undefined,
      saleUnit: parseSaleUnit(item.saleUnit) ?? undefined,
      couponDiscount: item.couponDiscount ?? undefined,
    })),
    subtotal: row.subtotal,
    discountTotal: row.discountTotal,
    total: row.total,
    taxSummary: row.taxSummaryJson ? JSON.parse(row.taxSummaryJson) : null,
    paymentMethod: row.paymentMethod,
    amountReceived: row.amountReceived,
    change: row.change,
    cashAmount: row.cashAmount,
    cardAmount: row.cardAmount,
    cardPaymentReference: row.cardPaymentReference,
    cashierId: row.cashierId,
    cashSessionId: row.cashSessionId,
    customerId: row.customerId,
    customerName: row.customerName,
    prescription: row.prescriptionJson ? JSON.parse(row.prescriptionJson) : null,
    prescriptionRetained: row.prescriptionRetained,
    controlledGroups: JSON.parse(row.controlledGroupsJson ?? '[]'),
    billing: row.billingJson ? JSON.parse(row.billingJson) : null,
    invoiceStatus: row.invoiceStatus ?? null,
    pharmacyTotal: row.pharmacyTotal ?? null,
    servicesTotal: row.servicesTotal ?? null,
    pharmacyCashAmount: row.pharmacyCashAmount ?? null,
    servicesCashAmount: row.servicesCashAmount ?? null,
    commissionTotal: row.commissionTotal ?? 0,
    coupon: parseCoupon(row.couponJson),
    syncReview: parseSyncReview(row.syncReviewJson),
    unreconciledAt: row.unreconciledAt ?? null,
    unreconciledReason: row.unreconciledReason ?? null,
    voidedAt: row.voidedAt,
    voidedBy: row.voidedBy ?? null,
    voidReason: row.voidReason ?? null,
    voidError: row.voidError ?? null,
    discardedAt: row.discardedAt ?? null,
    discardedBy: row.discardedBy ?? null,
    discardReason: row.discardReason ?? null,
    createdAt: row.createdAt,
  };
}

/**
 * Marcas de revisión con las que el servidor aceptó la venta (SPEC 52):
 * `{ stock, catalog, late }`, o `null`. Un JSON roto no tumba el historial.
 */
function parseSyncReview(json) {
  if (!json) {
    return null;
  }
  try {
    const review = JSON.parse(json);
    if (!review || typeof review !== 'object') {
      return null;
    }
    return {
      stock: review.stock && typeof review.stock === 'object' ? review.stock : null,
      catalog: review.catalog && typeof review.catalog === 'object' ? review.catalog : null,
      late: review.late === true,
    };
  } catch {
    return null;
  }
}

/** Serializa las marcas de revisión; sin ninguna marca no se guarda nada. */
function serializeSyncReview(review) {
  if (!review || typeof review !== 'object') {
    return null;
  }
  const limpio = {
    stock: review.stock && typeof review.stock === 'object' ? review.stock : null,
    catalog: review.catalog && typeof review.catalog === 'object' ? review.catalog : null,
    late: review.late === true,
  };
  return limpio.stock || limpio.catalog || limpio.late ? JSON.stringify(limpio) : null;
}

/** Cupón impreso en el ticket (`{ code, name, scope, discountAmount }`), o `null`. */
function parseCoupon(json) {
  if (!json) {
    return null;
  }
  try {
    const coupon = JSON.parse(json);
    return coupon && typeof coupon.code === 'string' ? coupon : null;
  } catch {
    return null;
  }
}

/**
 * Escribe la venta ya compuesta por el renderer (mismos cálculos que hoy hace
 * `SaleService` para la cola offline: tender, preview fiscal, grupos
 * controlados). El proceso main solo persiste; no rehace esa lógica.
 */
async function createLocal(prisma, sale) {
  if (!sale?.idempotencyKey) {
    throw new Error('createLocal requiere `idempotencyKey`');
  }
  // Reintento con la misma llave (doble clic, IPC repetido, reintento tras un
  // error de la UI): devuelve la venta ya registrada y NO vuelve a descontar stock.
  const previa = await findByIdempotencyKey(prisma, sale.idempotencyKey);
  if (previa) {
    return toSaleDto(previa);
  }
  try {
    return await prisma.$transaction((tx) => createLocalTx(tx, sale));
  } catch (error) {
    // Carrera entre dos llamadas simultáneas: la restricción UNIQUE de SQLite
    // rechaza a la segunda, que debe resolver a la venta de la primera.
    if (error?.code === 'P2002') {
      const ganadora = await findByIdempotencyKey(prisma, sale.idempotencyKey);
      if (ganadora) {
        return toSaleDto(ganadora);
      }
    }
    throw error;
  }
}

function findByIdempotencyKey(db, idempotencyKey) {
  return db.sale.findUnique({
    where: { idempotencyKey },
    include: { items: true, movements: true },
  });
}

/**
 * Venta + descuento de stock en UNA transacción: si el proceso muere a medias,
 * o no hay venta ni descuento, o están los dos. Antes eran dos escrituras y un
 * corte entre ellas dejaba la venta sin descontar.
 */
async function createLocalTx(prisma, sale) {
  const created = await prisma.sale.create({
    data: {
      folio: sale.folio,
      idempotencyKey: sale.idempotencyKey,
      subtotal: sale.subtotal,
      discountTotal: sale.discountTotal,
      total: sale.total,
      taxSummaryJson: sale.taxSummary ? JSON.stringify(sale.taxSummary) : null,
      paymentMethod: sale.paymentMethod,
      amountReceived: sale.amountReceived,
      change: sale.change,
      cashAmount: sale.cashAmount,
      cardAmount: sale.cardAmount,
      cardPaymentReference: sale.cardPaymentReference,
      cashSessionId: sale.cashSessionId,
      cashierId: sale.cashierId,
      customerId: sale.customerId ?? null,
      customerName: sale.customerName ?? null,
      prescriptionJson: sale.prescription ? JSON.stringify(sale.prescription) : null,
      prescriptionRetained: Boolean(sale.prescriptionRetained),
      controlledGroupsJson: JSON.stringify(sale.controlledGroups ?? []),
      billingJson: sale.billing ? JSON.stringify(sale.billing) : null,
      invoiceStatus: sale.invoiceStatus ?? null,
      payloadJson: JSON.stringify(sale.payload),
      // Denormalizados: el corte proyecta la venta y nunca recorre partidas.
      pharmacyTotal: sale.pharmacyTotal ?? sale.total,
      servicesTotal: sale.servicesTotal ?? 0,
      pharmacyCashAmount: sale.pharmacyCashAmount ?? sale.cashAmount ?? 0,
      servicesCashAmount: sale.servicesCashAmount ?? 0,
      commissionTotal: sale.commissionTotal ?? 0,
      couponJson: sale.coupon ? JSON.stringify(sale.coupon) : null,
      pendingPush: true,
      // Primer renglón de la bitácora: quién cobró y cuándo. El estado vive en la
      // venta; la historia, aquí.
      movements: {
        create: [
          {
            type: 'sale',
            userId: sale.cashierId,
            userLabel: sale.cashierLabel ?? null,
          },
        ],
      },
      items: {
        create: sale.items.map((item) => ({
          kind: item.kind ?? 'product',
          productId: (item.kind ?? 'product') === 'product' ? item.productId : null,
          serviceId: item.kind === 'service' ? item.serviceId : null,
          providerId: item.providerId ?? null,
          providerName: item.providerName ?? null,
          commissionRate: item.commissionRate ?? null,
          commissionAmount: item.commissionAmount ?? null,
          productName: item.productName,
          unitPrice: item.unitPrice,
          discountAmount: item.discountAmount,
          // Piezas, también en una partida por caja (ver `piecesOf`).
          quantity: piecesOf(item),
          subtotal: item.subtotal,
          saleDiscountShare: item.saleDiscountShare ?? null,
          netAmount: item.netAmount ?? null,
          taxesJson: item.taxes ? JSON.stringify(item.taxes) : null,
          promotionId: item.promotionId ?? null,
          promotionName: item.promotionName ?? null,
          promotionDiscount: item.promotionDiscount ?? null,
          saleUnit: parseSaleUnit(item.saleUnit) ? JSON.stringify(parseSaleUnit(item.saleUnit)) : null,
          couponDiscount: item.couponDiscount ?? null,
        })),
      },
    },
    include: { items: true, movements: true },
  });

  // Descuento optimista de stock local: mantiene la búsqueda de ESTA caja
  // consistente entre sync; no evita sobreventa entre dos cajas distintas.
  // `item.productId` es el id LOCAL del producto (el que ve el carrito), no el remoto.
  //
  // `updateMany` y no `update`: devuelve `count: 0` en vez de lanzar P2025 si el
  // producto no existe. Antes esto era un `.catch(() => undefined)` que tragaba
  // cualquier error, y era asimétrico con la reposición del `voidLocal`, que sí
  // reventaba. Las partidas de servicio no entran: no hay stock que mover.
  //
  // En una sola transacción, como ya hacían `voidLocal` y `discard`. Antes era
  // un `await` por partida: en SQLite cada uno es su propia transacción con su
  // propio fsync, así que un carrito de 15 renglones pagaba 15 escrituras a
  // disco en el momento del cobro. Y si el proceso moría a mitad del bucle, el
  // stock quedaba descontado a medias. El orden se conserva: `$transaction` con
  // arreglo ejecuta en secuencia.
  const productItems = productItemsOf(sale.items);
  for (const item of productItems) {
    await prisma.product.updateMany({
      where: { id: item.productId },
      data: { totalStock: { decrement: piecesOf(item) } },
    });
  }

  return toSaleDto(created);
}

/**
 * Anula localmente y repone el stock descontado. Si la venta nunca sincronizó
 * (`remoteId` null), no queda rastro que empujar: se anuló antes de existir en
 * el servidor. Si ya sincronizó, el llamador debe anularla también en el
 * backend (`POST /sales/:id/void`) — esta función solo refleja el resultado local.
 */
async function voidLocal(prisma, localId, voidedBy, voidedByLabel, reason) {
  /**
   * Todo dentro de una transacción y **reclamando** la venta con
   * `updateMany({ voidedAt: null })`: solo quien logra marcarla repone stock.
   * Leer `voidedAt` fuera de la transacción dejaba pasar a dos anulaciones
   * simultáneas (doble clic, o el sync y la UI a la vez) y cada una reponía el
   * stock completo: la caja quedaba con piezas que el servidor no tiene, y el
   * pull no lo corrige porque solo trae productos que cambiaron allá.
   */
  return prisma.$transaction(async (tx) => {
    const sale = await tx.sale.findUnique({ where: { id: localId }, include: { items: true } });
    // Descartada ya repuso su stock (`discard`): anularla lo repondría otra vez.
    if (!sale || sale.voidedAt || sale.discardedAt) {
      return sale ? toSaleDto(sale) : null;
    }

    const voidedAt = new Date();
    const claimed = await tx.sale.updateMany({
      where: { id: localId, voidedAt: null, discardedAt: null },
      data: {
        voidedAt,
        voidedBy,
        // Motivo (SPEC 62): viaja después en el `POST /sales/:id/void`, también
        // en la anulación offline y en la de dos pasos.
        voidReason: normalizeReason(reason),
        // Si ya existe en el servidor, el void remoto puede fallar (sin red) o
        // ni intentarse (lista con `pendingPush`/`remoteId` viejos). Encolar
        // siempre el cierre remoto: el éxito online lo limpia con
        // `markRemoteVoided`.
        ...(sale.remoteId ? { needsRemoteVoid: true } : {}),
      },
    });
    if (claimed.count === 0) {
      // Otra anulación ganó la carrera: ya repuso el stock y asentó su movimiento.
      return toSaleDto(await tx.sale.findUnique({ where: { id: localId }, include: { items: true } }));
    }

    // Solo productos, y con `updateMany`: una partida cuyo producto ya no existe
    // en local devolvía P2025 y **abortaba la anulación entera**, dejando la
    // venta viva. Anular nunca puede fallar por un problema de catálogo.
    for (const item of productItemsOf(sale.items)) {
      await tx.product.updateMany({
        where: { id: item.productId },
        data: { totalStock: { increment: item.quantity } },
      });
    }

    // La anulación se asienta como movimiento propio: el flag dice *que*
    // está anulada, el renglón dice *quién* y *cuándo* —que es lo que se
    // revisa cuando el turno no cuadra.
    const updated = await tx.sale.update({
      where: { id: localId },
      data: {
        movements: {
          create: [
            {
              type: 'void',
              userId: voidedBy,
              userLabel: voidedByLabel ?? null,
              reason: normalizeReason(reason),
              occurredAt: voidedAt,
            },
          ],
        },
      },
      include: { items: true },
    });
    return toSaleDto(updated);
  });
}

async function list(prisma, filters = {}) {
  // Una venta descartada (SPEC 62) ya no existe para la caja: la fila queda solo
  // como rastro. Antes se borraba; el historial tiene que verla igual que antes.
  const where = { discardedAt: null };
  if (filters.cashSessionId) {
    where.cashSessionId = filters.cashSessionId;
  }
  // La SQLite es del **equipo**, no del cajero: sin este filtro el historial
  // mostraba —y con permiso permitía anular— las ventas del turno de otro que
  // usó la misma caja. El admin no lo manda: para auditar necesita verlas todas.
  if (filters.cashierId) {
    where.cashierId = filters.cashierId;
  }
  if (filters.from || filters.to) {
    where.createdAt = {};
    if (filters.from) where.createdAt.gte = new Date(filters.from);
    if (filters.to) where.createdAt.lte = new Date(filters.to);
  }
  if (filters.includeVoided === false) {
    where.voidedAt = null;
  }

  const rows = await prisma.sale.findMany({
    where,
    include: { items: true },
    orderBy: { createdAt: 'desc' },
  });

  let sales = rows.map(toSaleDto);

  const term = filters.search?.trim().toLowerCase();
  if (term) {
    sales = sales.filter(
      (sale) =>
        sale.folio.toLowerCase().includes(term) ||
        sale.localFolio.toLowerCase().includes(term) ||
        sale.items.some((item) => item.productName.toLowerCase().includes(term)),
    );
  }

  return sales;
}

/**
 * Traduce los `productId` del payload al id que conoce el backend.
 *
 * El payload se congela al cobrar, y si el producto era nuevo todavía no tenía
 * `remoteId`: quedaba grabado el uuid local, que el backend no conoce (404
 * "Producto"). La traducción tiene que pasar **al empujar**, cuando el catálogo
 * ya subió y el producto sí tiene identidad remota.
 *
 * Devuelve `null` si algún producto sigue sin `remoteId`: esa venta no se manda
 * todavía —se queda pendiente, no bloqueada— y sale en el push siguiente, ya
 * con el catálogo sincronizado. Pasado `MAX_RESOLVE_ATTEMPTS`, `getPendingPush`
 * deja de esperar y la manda a revisión manual.
 *
 * Las partidas de servicio se saltan: su `serviceId` ya es el id remoto (el
 * catálogo es solo-pull), así que no hay nada que traducir.
 */
async function resolvePayloadProductIds(prisma, payload, mapaPrecargado = null) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  if (!items.length) {
    return payload;
  }

  const productItems = productItemsOf(items);
  if (!productItems.length) {
    return payload;
  }

  const remoteByAnyId = mapaPrecargado ?? (await buildRemoteIdMap(prisma, idsDePartidas(items)));

  const resolved = [];
  for (const item of items) {
    if ((item.kind ?? 'product') !== 'product') {
      resolved.push(item);
      continue;
    }
    const remoteId = remoteByAnyId.get(item.productId);
    if (!remoteId) {
      return null;
    }
    resolved.push({ ...item, productId: remoteId });
  }

  return { ...payload, items: resolved };
}

/** Ids de producto de las partidas de producto de un payload (sin repetir). */
function idsDePartidas(items) {
  return [...new Set(productItemsOf(items).map((item) => item.productId).filter(Boolean))];
}

/**
 * Mapa `id local | remoteId → remoteId` para los productos pedidos.
 *
 * Se construye de una vez para TODAS las ventas de la cola en vez de una
 * consulta por venta: tras una caída de red la cola trae cientos de ventas y
 * este `findMany` corría una vez por cada una, en cada horario de sync, casi
 * siempre pidiendo los mismos productos.
 */
async function buildRemoteIdMap(prisma, ids) {
  const remoteByAnyId = new Map();
  if (!ids.length) {
    return remoteByAnyId;
  }
  const products = await prisma.product.findMany({
    where: { OR: [{ id: { in: ids } }, { remoteId: { in: ids } }] },
    select: { id: true, remoteId: true },
  });
  const known = new Set();
  for (const product of products) {
    known.add(product.id);
    if (product.remoteId) {
      known.add(product.remoteId);
      remoteByAnyId.set(product.id, product.remoteId);
      remoteByAnyId.set(product.remoteId, product.remoteId);
    }
  }
  // Producto que **no existe** en la tabla local pero cuyo id tiene forma de id
  // de Firestore: el payload ya viaja con el remoto (`remoteId ?? id` al cobrar)
  // y la fila local se perdió (base restaurada, catálogo purgado). Antes la venta
  // esperaba para siempre a una fila que nunca iba a aparecer; ahora se manda tal
  // cual, igual que `resolvePayloadCashSession` con el turno sin fila local. Un
  // id local (uuid) nunca tiene esa forma, así que no hay ambigüedad.
  for (const id of ids) {
    if (!known.has(id) && looksLikeRemoteId(id)) {
      remoteByAnyId.set(id, id);
    }
  }
  return remoteByAnyId;
}

/**
 * Parsea los payloads de las filas y precarga de una sola consulta el mapa de
 * ids remotos que necesitan todas ellas.
 */
async function prepararCola(prisma, rows) {
  const payloads = rows.map((row) => JSON.parse(row.payloadJson));
  const ids = [
    ...new Set(payloads.flatMap((payload) => idsDePartidas(payload?.items ?? []))),
  ];
  return { payloads, remoteByAnyId: await buildRemoteIdMap(prisma, ids) };
}

/**
 * Lo que el servidor **rechazó**. Se separa de la cola normal porque no se
 * reintenta solo: alguien tiene que leer el motivo y decidir. Sin esta consulta
 * los rechazos quedaban invisibles —ni pendientes ni avisados— y una venta ya
 * cobrada podía llevar días sin llegar al servidor.
 */
async function listBlocked(prisma, { ownerUid } = {}) {
  const rows = await prisma.sale.findMany({
    where: { pushError: { not: null }, ...(ownerUid ? { cashierId: ownerUid } : {}) },
    include: { items: true },
    orderBy: { createdAt: 'asc' },
  });
  const registros = [];
  for (const row of rows) {
    registros.push({
      kind: 'sale',
      id: row.id,
      label: row.remoteFolio ?? row.folio ?? row.id,
      detail: `$${Number(row.total ?? 0).toFixed(2)}`,
      occurredAt: row.createdAt,
      reason: row.pushError,
      // Bloqueo por espera (contador al tope o texto viejo): se diagnostica en
      // vivo qué dependencia falta; un rechazo del servidor, por su texto.
      diagnosis: isWaitBlocked(row)
        ? await diagnoseDependency(prisma, row)
        : diagnoseReason(row.pushError),
      // Qué la detiene (turno/productos sin identidad remota). El panel los
      // muestra y decide si ofrece "Arreglar". Vacío en rechazos del servidor
      // que no dependen de nada local (stock, llave reciclada…).
      blockers: await blockersOfRow(prisma, row),
    });
  }
  // Anulaciones que el servidor rechazó (SPEC 62): la venta ya subió y aquí está
  // anulada, pero allá sigue activa. No se reintentan solas: un admin la anula
  // desde su sesión con "Reintentar" (`clearVoidError`).
  const anulaciones = await prisma.sale.findMany({
    where: { voidError: { not: null }, ...(ownerUid ? { cashierId: ownerUid } : {}) },
    orderBy: { createdAt: 'asc' },
  });
  for (const row of anulaciones) {
    registros.push({
      kind: 'saleVoid',
      id: row.id,
      label: `Anulación de ${row.remoteFolio ?? row.folio ?? row.id}`,
      detail: `$${Number(row.total ?? 0).toFixed(2)}`,
      occurredAt: row.voidedAt ?? row.createdAt,
      reason: row.voidError,
      diagnosis: { code: 'anulacion-rechazada' },
      blockers: [],
    });
  }
  return registros;
}

/**
 * Qué le falta **hoy** a una venta bloqueada por intentos. Se mira en vivo, no
 * se guarda: entre el bloqueo y que el cajero abra el panel, el turno o el
 * producto pudieron haber subido (`listo-para-reintentar`).
 */
async function diagnoseDependency(prisma, row) {
  let payload;
  try {
    payload = JSON.parse(row.payloadJson);
  } catch {
    return { code: 'desconocido' };
  }
  const ids = idsDePartidas(payload?.items ?? []);
  const remoteByAnyId = await buildRemoteIdMap(prisma, ids);
  const faltantes = ids.filter((id) => !remoteByAnyId.has(id));
  if (faltantes.length) {
    const productos = await prisma.product.findMany({
      where: { id: { in: faltantes } },
      select: { id: true, name: true, catalogPushError: true },
    });
    if (productos.length < faltantes.length) {
      return { code: 'producto-no-encontrado' };
    }
    const rechazado = productos.find((producto) => producto.catalogPushError);
    const producto = rechazado ?? productos[0];
    return {
      code: rechazado ? 'producto-rechazado' : 'producto-sin-subir',
      dependency: { kind: 'product', label: producto.name ?? 'Producto' },
    };
  }
  const sessionId = payload?.cashSessionId;
  const session = sessionId ? await prisma.cashSession.findUnique({ where: { id: sessionId } }) : null;
  if (session && !session.remoteId) {
    return {
      code: session.pushError ? 'turno-rechazado' : 'turno-sin-subir',
      dependency: { kind: 'cashSession', label: etiquetaTurno(session) },
    };
  }
  return { code: 'listo-para-reintentar' };
}

/** Cómo reconoce el cajero un turno: quién lo abrió y cuándo. */
function etiquetaTurno(session) {
  const abierto = session.openedAt ? new Date(session.openedAt) : null;
  const cuando = abierto
    ? abierto.toLocaleString('es-MX', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : '';
  const quien = session.openedByLabel ?? '';
  return ['Turno', quien && `de ${quien}`, cuando && `abierto el ${cuando}`].filter(Boolean).join(' ');
}

/** Bloqueadores de una fila de venta ya leída; nunca lanza (es para la UI). */
async function blockersOfRow(prisma, row) {
  try {
    return await blockersForPayload(prisma, JSON.parse(row.payloadJson), row.items ?? []);
  } catch {
    return [];
  }
}

/** Bloqueada por esperar a su turno/productos (no por un rechazo del servidor). */
function isWaitBlocked(row) {
  if (!row.pushError) {
    return false;
  }
  // Solo `getPendingPush` lleva el contador al tope, y lo devuelve a 0 en cuanto
  // el payload resuelve o alguien reintenta: un rechazo del servidor nunca deja
  // el contador ahí. El texto viejo cubre las ventas bloqueadas antes de esto.
  return (
    (row.payloadResolveAttempts ?? 0) >= MAX_RESOLVE_ATTEMPTS ||
    String(row.pushError).toLowerCase().includes(LEGACY_WAIT_MESSAGE)
  );
}

/**
 * Autocorrección de las ventas bloqueadas por espera.
 *
 * - Si sus bloqueadores ya se resolvieron (el turno o el producto subió después,
 *   o el producto faltante resultó tener id remoto), vuelven a la cola con el
 *   cupo de intentos repuesto. Antes se quedaban en el panel de rechazados
 *   aunque ya no hubiera nada que esperar, hasta que alguien pulsara
 *   "Reintentar".
 * - Si siguen bloqueadas pero con el mensaje genérico de antes, se reescribe con
 *   el bloqueador concreto: así las cajas que ya tenían ventas atoradas en
 *   producción pasan a decir **qué** las detiene sin intervención.
 */
async function healResolvedWaitBlocks(prisma) {
  const filas = await prisma.sale.findMany({
    where: { pendingPush: true, pushError: { not: null } },
    include: { items: true },
  });
  for (const fila of filas) {
    if (!isWaitBlocked(fila)) {
      continue;
    }
    const blockers = await blockersOfRow(prisma, fila);
    if (!blockers.length) {
      await prisma.sale.update({
        where: { id: fila.id },
        data: { pushError: null, payloadResolveAttempts: 0 },
      });
      await syncLog.appendSafe(prisma, {
        level: 'info',
        entity: 'sale',
        ref: fila.id,
        message: `Venta ${fila.folio} desbloqueada: su turno y sus productos ya sincronizaron.`,
      });
      continue;
    }
    const message = describeBlockers(blockers);
    if (message !== fila.pushError) {
      await prisma.sale.update({
        where: { id: fila.id },
        data: { pushError: message, payloadResolveAttempts: Math.max(fila.payloadResolveAttempts ?? 0, MAX_RESOLVE_ATTEMPTS) },
      });
    }
  }
}

/**
 * Traduce el turno del payload al id que conoce el servidor.
 *
 * La venta se guarda con el id **local** del turno (SQLite), porque al cobrar el
 * turno puede no haber sincronizado todavía. Sin esta traducción el backend
 * buscaba ese uuid, no lo encontraba y respondía "Turno de caja no encontrado":
 * le pasaba a **toda** venta de un turno abierto sin conexión. Es la misma
 * traducción que ya se hacía con los productos, que faltaba aquí.
 *
 * Devuelve `null` si el turno aún no sube: la venta espera al siguiente ciclo en
 * vez de viajar con un id condenado.
 */
async function resolvePayloadCashSession(prisma, payload) {
  const localId = payload?.cashSessionId;
  if (!localId) {
    return payload;
  }
  const session = await prisma.cashSession.findUnique({ where: { id: localId } });
  // Sin fila local, el id ya es remoto (venta de un turno que nació en el
  // servidor): se manda tal cual.
  if (!session) {
    return payload;
  }
  if (!session.remoteId) {
    return null;
  }
  return { ...payload, cashSessionId: session.remoteId };
}

/**
 * ¿Lo que le falta a esta venta va **en camino** o está **atorado**?
 *
 * En camino = el turno o el producto siguen en su propia cola sin rechazo: van a
 * subir en este mismo ciclo o en el siguiente, y la venta solo tiene que
 * esperar. Contar ese intento la condenaba sin motivo: `SyncScheduler.runPush`
 * empuja ventas antes del alta de turnos (paso 2), así que una venta de turno
 * nuevo gastaba un intento en **cada** ciclo aunque todo fuera bien, y con el
 * alta fallando por red cada "sincronizar" gastaba dos. Con tres clics, la
 * venta salía como rechazada sin que el servidor la hubiera visto.
 *
 * Atorado = rechazado, o fuera de toda cola (nunca va a subir solo): ahí sí se
 * cuenta, para que acabe visible en el panel de rechazadas.
 *
 * `cache` evita repetir la consulta del turno: tras una caída de red, cientos de
 * ventas esperan al mismo.
 */
async function dependenciaEnCamino(prisma, payload, conProductos, remoteByAnyId, cache) {
  if (!conProductos) {
    const faltantes = idsDePartidas(payload?.items ?? []).filter((id) => !remoteByAnyId.has(id));
    if (!faltantes.length) {
      return false;
    }
    const productos = await prisma.product.findMany({
      where: { id: { in: faltantes } },
      select: { id: true, pendingCatalogPush: true, catalogPushError: true },
    });
    return (
      productos.length === faltantes.length &&
      productos.every((producto) => producto.pendingCatalogPush && !producto.catalogPushError)
    );
  }
  const sessionId = payload?.cashSessionId;
  if (!sessionId) {
    return false;
  }
  if (!cache.has(sessionId)) {
    const session = await prisma.cashSession.findUnique({ where: { id: sessionId } });
    cache.set(sessionId, Boolean(session?.pendingPush && !session.pushError));
  }
  return cache.get(sessionId);
}

/**
 * Ventas que quedaron bloqueadas con "turno cerrado" no se arreglan
 * reintentando el mismo POST: el Angular las manda a `unreconciled`. Limpiar
 * el `pushError` las vuelve a poner en cola para ese camino (antes quedaban
 * atrapadas para siempre en el badge de rechazados).
 */
async function healClosedShiftBlocks(prisma) {
  const bloqueadas = await prisma.sale.findMany({
    where: { pendingPush: true, pushError: { not: null } },
    select: { id: true, pushError: true, payloadResolveAttempts: true },
  });
  for (const fila of bloqueadas) {
    // Un bloqueo por espera puede citar el error del turno ("…su apertura
    // falló: el turno de caja ya está cerrado"): no es un rechazo de la venta y
    // limpiarlo aquí solo la haría rebotar contra el mismo bloqueo cada ciclo.
    if (isWaitBlocked(fila)) {
      continue;
    }
    const msg = String(fila.pushError).toLowerCase();
    if (!(msg.includes('turno') && msg.includes('cerrado'))) {
      continue;
    }
    await prisma.sale.update({
      where: { id: fila.id },
      data: { pushError: null },
    });
  }
}

/**
 * Ventas listas para subir.
 *
 * `ownerUid`: solo las de ese cajero (ver `ownerFilter` en cash-sessions).
 *
 * `contarIntentos`: **solo el push real debe pasarlo en `true`**. El contador de
 * `payloadResolveAttempts` existe para que una venta cuyo producto o turno nunca
 * sincronice acabe visible en el panel de rechazadas en vez de quedar invisible
 * para siempre; pero esta misma consulta la usan la barra de pendientes y el
 * conteo del shell, que se refrescan al cobrar, al descartar y al reintentar.
 * Contando ahí, el cupo se gastaba en ~6 refrescos de pantalla en vez de 6
 * ciclos de sync: con el turno todavía sin `remoteId` (caja sin red), a la sexta
 * venta cobrada la primera ya estaba bloqueada y salía de la cola.
 */
async function getPendingPush(prisma, { ownerUid, contarIntentos = false } = {}) {
  await healClosedShiftBlocks(prisma);
  await healResolvedWaitBlocks(prisma);
  const rows = await prisma.sale.findMany({
    // Una venta anulada que nunca llegó a existir en el servidor va por otro
    // camino (`getPendingVoided`: se crea y se anula, para que quede el rastro
    // completo). Y una venta con `pushError` quedó bloqueada a propósito: no se
    // reintenta sola, solo cuando el cajero la revisa (`clearPushError`).
    where: {
      pendingPush: true,
      pushError: null,
      discardedAt: null,
      NOT: { remoteId: null, voidedAt: { not: null } },
      ...(ownerUid ? { cashierId: ownerUid } : {}),
    },
    include: { items: true },
    orderBy: { createdAt: 'asc' },
  });

  const { payloads, remoteByAnyId } = await prepararCola(prisma, rows);

  const pending = [];
  const turnosEnCamino = new Map();
  for (const [indice, row] of rows.entries()) {
    const conProductos = await resolvePayloadProductIds(prisma, payloads[indice], remoteByAnyId);
    const payload = conProductos && (await resolvePayloadCashSession(prisma, conProductos));
    if (!payload) {
      // Su producto aún no sube; entra en el push siguiente... pero no para
      // siempre. Antes esto era un `continue` sin memoria: una venta cuyo
      // producto nunca sincronizara quedaba invisible, sin aparecer como
      // pendiente ni como bloqueada, y nadie se enteraba.
      if (!contarIntentos) {
        // Lectura para la UI: no consume cupo, pero **sí** se reporta. Omitirla
        // dejaba a la cajera sin señal alguna: una venta cobrada cuyo turno
        // todavía no sube no salía en la barra de pendientes ni en el conteo,
        // así que el aviso del corte decía "Quedan 1" con dos movimientos sin
        // subir. Solo se hacía visible al agotar los intentos, ya bloqueada.
        // Va sin `payload` a propósito: todavía no se puede enviar.
        pending.push({
          ...toSaleDto(row),
          payload: null,
          esperandoPor: conProductos ? 'turno' : 'catalogo',
        });
        continue;
      }
      if (await dependenciaEnCamino(prisma, payloads[indice], conProductos, remoteByAnyId, turnosEnCamino)) {
        continue;
      }
      const attempts = (row.payloadResolveAttempts ?? 0) + 1;
      const blockers = await blockersForPayload(prisma, payloads[indice], row.items ?? []);
      // Un producto con id **local** (uuid) que ya no está en la tabla no va a
      // aparecer nunca: solo esta caja lo conocía. Esperar seis ciclos solo
      // retrasaba el aviso dos días; se bloquea en el acto con el motivo.
      const unrecoverable = blockers.some(
        (blocker) => blocker.missingLocally && looksLikeLocalId(blocker.localId),
      );
      if (attempts >= MAX_RESOLVE_ATTEMPTS || unrecoverable) {
        const message = describeBlockers(blockers);
        await prisma.sale.update({
          where: { id: row.id },
          data: {
            // Al tope aunque se bloquee antes: es la marca con la que el healing
            // reconoce un bloqueo por espera (ver `isWaitBlocked`).
            payloadResolveAttempts: Math.max(attempts, MAX_RESOLVE_ATTEMPTS),
            pushError: message,
          },
        });
        await syncLog.appendSafe(prisma, {
          level: 'warn',
          entity: 'sale',
          ref: row.id,
          message: `Venta ${row.folio} bloqueada: ${message}`,
        });
      } else {
        await prisma.sale.update({ where: { id: row.id }, data: { payloadResolveAttempts: attempts } });
      }
      continue;
    }
    if (contarIntentos) {
      // Sale hacia el servidor (SPEC 62): desde aquí la venta **pudo** llegar,
      // aunque se pierda la respuesta, y ya no se puede descartar.
      await prisma.sale.update({
        where: { id: row.id },
        data: { payloadResolveAttempts: 0, pushAttempts: { increment: 1 } },
      });
    }
    pending.push({ ...toSaleDto(row), payload: conAutor(payload, row.cashierId) });
  }
  return pending;
}

/**
 * Ventas anuladas que **nunca** llegaron al servidor. Se crean y se anulan allá
 * en dos pasos, para que el movimiento exista completo: la venta, su anulación,
 * el contra-asiento del libro de control y la auditoría. Sin esto, el backend no
 * se entera de que esa venta ocurrió.
 *
 * `contarIntentos`: **solo el envío real** lo pasa en `true` (SPEC 62): marca que
 * la venta salió hacia el servidor (`pushAttempts`) y ya no se puede descartar.
 * El conteo de pendientes (`SyncScheduler.countPending`) lee sin contar.
 */
async function getPendingVoided(prisma, { ownerUid, contarIntentos = false } = {}) {
  const rows = await prisma.sale.findMany({
    where: {
      pendingPush: true,
      pushError: null,
      remoteId: null,
      voidedAt: { not: null },
      discardedAt: null,
      ...(ownerUid ? { cashierId: ownerUid } : {}),
    },
    include: { items: true },
    orderBy: { createdAt: 'asc' },
  });

  const { payloads, remoteByAnyId } = await prepararCola(prisma, rows);

  const pending = [];
  for (const [indice, row] of rows.entries()) {
    const conProductos = await resolvePayloadProductIds(prisma, payloads[indice], remoteByAnyId);
    // Misma traducción de turno que en `getPendingPush`: esta ruta también manda
    // la venta al servidor (la crea y la anula), así que sin esto viajaba con el
    // id local del turno y moría igual con "Turno de caja no encontrado".
    const payload = conProductos && (await resolvePayloadCashSession(prisma, conProductos));
    if (!payload) {
      continue;
    }
    if (contarIntentos) {
      // Sale hacia el servidor: desde aquí pudo llegar y ya no se puede descartar.
      await prisma.sale.update({ where: { id: row.id }, data: { pushAttempts: { increment: 1 } } });
    }
    pending.push({
      ...toSaleDto(row),
      // También sube por `/sales/bulk` (se crea y luego se anula): mismo autor.
      // El motivo viaja también en el alta (SPEC 62); el backend lo usa en el
      // `POST /sales/:id/void` del segundo paso y lo ignora al crear.
      payload: row.voidReason
        ? { ...conAutor(payload, row.cashierId), voidReason: row.voidReason }
        : conAutor(payload, row.cashierId),
      voidedAt: row.voidedAt ? row.voidedAt.toISOString() : null,
      voidedBy: row.voidedBy ?? null,
      voidReason: row.voidReason ?? null,
    });
  }
  return pending;
}

/**
 * Agrega `soldBy` (SPEC 54) al payload: el uid de Firebase de quien **cobró**,
 * que es el `cashierId` con que se guardó la venta local (`auth.user().uid`).
 * Cuando otro usuario sube la cola de esta caja, el servidor atribuye la venta
 * al que cobró y no al que sincroniza, y la llave de idempotencia deja de
 * depender de quien sube (un reintento por otro usuario no la duplica).
 *
 * Se agrega al enviar y no al cobrar para que las ventas que ya estaban en la
 * cola también lo lleven. Un `soldBy` que ya traiga el payload se respeta; sin
 * cajero (venta vieja sin uid) no se manda y el servidor usa al llamante.
 */
function conAutor(payload, cashierId) {
  if (!payload || typeof payload !== 'object' || payload.soldBy) {
    return payload;
  }
  return typeof cashierId === 'string' && cashierId.trim()
    ? { ...payload, soldBy: cashierId }
    : payload;
}

/**
 * Lo necesario para mandar una venta a `POST /sales/unreconciled` cuando su
 * payload **no** puede resolverse: el turno nunca subió (su alta la rechazó el
 * servidor de forma permanente) y la venta no saldría jamás de la caja.
 *
 * Los productos se traducen a su id remoto donde se pueda y el resto viaja
 * como está (el backend guarda el payload íntegro para conciliarlo a mano). El
 * turno solo se manda si ya tiene `remoteId`; si no, se **omite**: un id local
 * no le dice nada al servidor, y el dinero tiene que quedar registrado igual.
 */
async function prepareUnreconciled(prisma, localId) {
  const row = await prisma.sale.findUnique({ where: { id: localId }, include: { items: true } });
  if (!row) {
    return null;
  }
  const payload = JSON.parse(row.payloadJson);
  const ids = idsDePartidas(payload?.items ?? []);
  const remoteByAnyId = await buildRemoteIdMap(prisma, ids);
  const items = (payload?.items ?? []).map((item) =>
    (item.kind ?? 'product') === 'product' && remoteByAnyId.has(item.productId)
      ? { ...item, productId: remoteByAnyId.get(item.productId) }
      : item,
  );

  let cashSessionId = null;
  if (payload?.cashSessionId) {
    const session = await prisma.cashSession.findUnique({ where: { id: payload.cashSessionId } });
    // Sin fila local el id ya es remoto (misma regla que `resolvePayloadCashSession`).
    cashSessionId = session ? session.remoteId ?? null : payload.cashSessionId;
  }
  const sinTurno = conAutor({ ...(payload ?? {}), items }, row.cashierId);
  delete sinTurno.cashSessionId;
  return {
    ...toSaleDto(row),
    cashSessionId,
    payload: cashSessionId ? { ...sinTurno, cashSessionId } : sinTurno,
  };
}

async function markSynced(prisma, localId, remoteId, remoteFolio, review = null) {
  // Marcas de revisión (SPEC 52): la venta quedó registrada, con faltante,
  // catálogo inactivo o turno cerrado; el historial las muestra.
  const syncReviewJson = serializeSyncReview(review);
  // Se reclama la venta solo si sigue sin anular, en una sola sentencia: leer
  // `voidedAt` y escribir después dejaba una ventana en la que una anulación
  // intermedia quedaba sin cola de void remoto.
  const claimed = await prisma.sale.updateMany({
    where: { id: localId, voidedAt: null },
    data: { remoteId, remoteFolio, pendingPush: false, pushError: null, syncReviewJson },
  });
  if (claimed.count > 0) {
    return;
  }
  // El cajero anuló esta venta en local mientras el push ya estaba en vuelo:
  // el servidor la acaba de crear como ACTIVA. No se puede dar por
  // sincronizada sin más —quedaría viva en el backend sin que nadie se
  // entere—, así que se guarda el remoteId y se marca para un
  // `POST /sales/:id/void` remoto explícito en el próximo sync.
  await prisma.sale.update({
    where: { id: localId },
    data: {
      remoteId,
      remoteFolio,
      pushError: null,
      pendingPush: false,
      needsRemoteVoid: true,
      syncReviewJson,
    },
  });
}

/**
 * La venta quedó guardada en `unreconciledSales` del servidor: sale de la cola
 * de push —insistir no la va a registrar— pero conserva el motivo para que el
 * historial pueda explicarla.
 */
async function markUnreconciled(prisma, localId, reason) {
  await prisma.sale.update({
    where: { id: localId },
    data: {
      unreconciledAt: new Date(),
      unreconciledReason: reason,
      pendingPush: false,
      pushError: null,
    },
  });
}

async function markPushFailed(prisma, localId, message) {
  await prisma.sale.update({ where: { id: localId }, data: { pushError: message } });
}

/** Ventas ya sincronizadas que se anularon en local durante la carrera de `markSynced`. */
async function getNeedingRemoteVoid(prisma, { ownerUid } = {}) {
  const rows = await prisma.sale.findMany({
    where: {
      needsRemoteVoid: true,
      remoteId: { not: null },
      // Rechazada con un 4xx (SPEC 62): espera a un admin, no se reintenta sola.
      voidError: null,
      ...(ownerUid ? { cashierId: ownerUid } : {}),
    },
    // El instante, el cajero y el motivo de **entonces**: el backend los usa
    // para no sellar la anulación con la hora del sync ni a nombre de quien
    // sincronizó.
    select: { id: true, remoteId: true, voidedAt: true, voidedBy: true, voidReason: true },
  });
  return rows.map((row) => ({
    id: row.id,
    remoteId: row.remoteId,
    voidedAt: row.voidedAt ? row.voidedAt.toISOString() : null,
    voidedBy: row.voidedBy ?? null,
    voidReason: row.voidReason ?? null,
  }));
}

/**
 * El servidor rechazó la anulación remota con un 4xx (SPEC 62): `VOID_FORBIDDEN`,
 * `HAS_RETURNS`, `SESSION_FORBIDDEN`… Reintentar lo mismo no la va a aceptar, así
 * que deja de intentarse en silencio y aparece en "Rechazados". Sigue marcada
 * `needsRemoteVoid`: el "Reintentar" de un admin solo limpia el error.
 */
async function markVoidFailed(prisma, localId, message) {
  await prisma.sale.update({
    where: { id: localId },
    data: { voidError: String(message ?? 'El servidor rechazó la anulación.').slice(0, 1000) },
  });
}

/** "Reintentar" del panel: la anulación remota vuelve a la cola. */
async function clearVoidError(prisma, localId) {
  await prisma.sale.update({ where: { id: localId }, data: { voidError: null } });
}

/**
 * Venta local por su llave de cobro, o `null` (SPEC 66): la pantalla de venta la
 * busca al restaurar un borrador del ticket. Incluye anuladas y descartadas: si
 * la llave ya se usó, ese ticket ya se cobró y no se vuelve a cobrar.
 */
async function getByIdempotencyKey(prisma, idempotencyKey) {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey) {
    return null;
  }
  const row = await findByIdempotencyKey(prisma, idempotencyKey);
  return row ? toSaleDto(row) : null;
}

/**
 * Marca una venta **ya sincronizada** para anularse también en el servidor en el
 * próximo sync. Es el camino de la anulación sin red: en local ya quedó anulada
 * y el stock repuesto, pero el backend todavía la tiene activa.
 *
 * `updateMany` con `remoteId: { not: null }` en vez de `update`: si la venta
 * nunca sincronizó no hay nada que anular allá, y marcarla dejaría a
 * `reconcileRemoteVoids` girando contra un id inexistente.
 */
/** Bitácora de una venta, del movimiento más viejo al más nuevo. */
async function listMovements(prisma, saleId) {
  const rows = await prisma.saleMovement.findMany({
    where: { saleId },
    orderBy: { occurredAt: 'asc' },
  });
  return rows.map((row) => ({
    id: row.id,
    saleId: row.saleId,
    type: row.type,
    userId: row.userId,
    userLabel: row.userLabel ?? null,
    reason: row.reason ?? null,
    occurredAt: row.occurredAt.toISOString(),
  }));
}

async function markNeedsRemoteVoid(prisma, localId) {
  await prisma.sale.updateMany({
    where: { id: localId, remoteId: { not: null } },
    data: { needsRemoteVoid: true },
  });
}

async function markRemoteVoided(prisma, localId) {
  await prisma.sale.update({ where: { id: localId }, data: { needsRemoteVoid: false, voidError: null } });
}

/**
 * Una sola vez (ver `client.js`): reencola voids que quedaron solo en local
 * porque la UI anuló con `pendingPush` viejo sin mirar el `remoteId` ya
 * guardado. El sync siguiente hace `POST /void`; si allá ya estaba anulada,
 * cuenta como éxito.
 */
async function requeueOrphanRemoteVoids(prisma) {
  await prisma.sale.updateMany({
    where: {
      voidedAt: { not: null },
      remoteId: { not: null },
      needsRemoteVoid: false,
    },
    data: { needsRemoteVoid: true },
  });
}

/**
 * Reintentar de verdad: además del error, repone el cupo de intentos. Sin esto,
 * una venta bloqueada por "su turno o su producto no sincroniza" volvía a
 * bloquearse en el primer push siguiente, porque el contador seguía en el tope.
 */
async function clearPushError(prisma, localId) {
  await prisma.sale.update({
    where: { id: localId },
    data: { pushError: null, payloadResolveAttempts: 0 },
  });
}

/**
 * Descarta una venta que **nunca llegó** al servidor (SPEC 62). Es lógico: la fila
 * queda con `discardedAt`/`discardedBy`/`discardReason` y sale de la cola, del
 * historial y del corte; el stock se repone como antes. Deja renglón en `SyncLog`.
 *
 * Se rechaza si la venta tiene `remoteId` (existe allá: se anula, no se descarta)
 * o si ya salió alguna vez hacia el servidor (`pushAttempts > 0`): pudo llegar
 * aunque se perdiera la respuesta, y borrarla aquí dejaría las dos bases
 * discrepando. El motivo es obligatorio.
 *
 * El stock solo se repone si la venta seguía viva: una anulada ya lo repuso en
 * `voidLocal`. El descarte reclama la fila (`updateMany` con `discardedAt: null`),
 * así que dos descartes simultáneos no reponen dos veces.
 */
async function discard(prisma, localId, { discardedBy, reason } = {}) {
  const motivo = normalizeReason(reason);
  if (!motivo || motivo.length < REASON_MIN_LENGTH) {
    throw new Error(`El motivo del descarte es obligatorio (mínimo ${REASON_MIN_LENGTH} caracteres).`);
  }
  const discardedAt = new Date();
  const resultado = await prisma.$transaction(async (tx) => {
    const sale = await tx.sale.findUnique({ where: { id: localId }, include: { items: true } });
    if (!sale || sale.discardedAt) {
      return null;
    }
    if (sale.remoteId) {
      throw new Error('Ya está en el servidor; anúlala.');
    }
    if ((sale.pushAttempts ?? 0) > 0) {
      throw new Error(
        'Esta venta ya se envió al servidor y pudo registrarse allá: no se puede descartar. ' +
          'Reinténtala o mándala a conciliación.',
      );
    }
    // `remoteId: null` y `pushAttempts: 0`: si la venta sale entre la lectura y
    // aquí, no se toca.
    const claimed = await tx.sale.updateMany({
      where: { id: localId, remoteId: null, discardedAt: null, pushAttempts: 0 },
      data: {
        discardedAt,
        discardedBy: discardedBy ?? null,
        discardReason: motivo,
        pendingPush: false,
        pushError: null,
        needsRemoteVoid: false,
      },
    });
    if (claimed.count === 0) {
      return null;
    }
    if (!sale.voidedAt) {
      for (const item of productItemsOf(sale.items)) {
        await tx.product.updateMany({
          where: { id: item.productId },
          data: { totalStock: { increment: item.quantity } },
        });
      }
    }
    return sale;
  });
  if (resultado) {
    await syncLog.appendSafe(prisma, {
      level: 'warn',
      entity: 'sale',
      ref: localId,
      message:
        `Venta ${resultado.folio} ($${Number(resultado.total ?? 0).toFixed(2)}) descartada` +
        `${discardedBy ? ` por ${discardedBy}` : ''}: ${motivo}`,
    });
  }
  return resultado
    ? toSaleDto({
        ...resultado,
        discardedAt,
        discardedBy: discardedBy ?? null,
        discardReason: motivo,
        pendingPush: false,
        pushError: null,
      })
    : null;
}

module.exports = {
  createLocal,
  list,
  voidLocal,
  getPendingPush,
  listBlocked,
  getPendingVoided,
  prepareUnreconciled,
  healResolvedWaitBlocks,
  isWaitBlocked,
  MAX_RESOLVE_ATTEMPTS,
  markSynced,
  markPushFailed,
  markUnreconciled,
  clearPushError,
  discard,
  toSaleDto,
  getNeedingRemoteVoid,
  listMovements,
  markNeedsRemoteVoid,
  markRemoteVoided,
  markVoidFailed,
  clearVoidError,
  getByIdempotencyKey,
  requeueOrphanRemoteVoids,
  REASON_MIN_LENGTH,
};
