/**
 * Id de este equipo (`get-device-info`, el mismo que usa el diagnóstico remoto)
 * para las llaves de idempotencia por caja (SPEC 54): el backend arma la llave
 * con él y no con quien sincroniza. Devuelve un lector que lo pide una vez; si
 * falla (preload viejo) devuelve `null` y el siguiente envío lo vuelve a pedir.
 */
export function deviceIdReader(): () => Promise<string | null> {
  let pending: Promise<string | null> | null = null;
  return () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(() => window.electronAPI?.getDeviceInfo?.())
        .then((info) => {
          const id = (info as { id?: unknown } | null | undefined)?.id;
          return typeof id === 'string' && id.trim() ? id.trim() : null;
        })
        .catch(() => null)
        .then((id) => {
          if (!id) {
            pending = null;
          }
          return id;
        });
    }
    return pending;
  };
}
