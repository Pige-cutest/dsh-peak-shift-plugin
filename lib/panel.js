/**
 * A dedicated Connection channel uses dsh's authenticated browser transport.
 * Leave the shared /api interceptor to Typert. The registration is owned and
 * disposed by the injecting fiber, including on a Connection reload.
 */
export function registerPanel(ctx, namespace, snapshot, resume, writable) {
  ctx.inject(['connection', 'webServer'], (child) => {
    const connection = child.connection;
    if (typeof connection.rpc?.handle !== 'function') return;
    const fail = (code) => ({ ok: false, error: { code, message: code, details: {} } });
    try {
      connection.rpc.handle('/dsh-peak-shift', async (endpoint, payload, signal, peer) => {
        // 0.2 has a single authenticated operator. 0.3 also admits other
        // principals, which must never see the owner's list of sessions.
        const owner = peer?.principal ? peer.principal.kind === 'owner' : peer && peer === connection.operator;
        if (!owner) return fail('forbidden');
        if (signal.aborted || payload?.ns !== namespace) return fail('invalid-request');
        if (endpoint === 'resume' || endpoint === 'resume-all') {
          if (!writable()) return fail('read-only');
          if (endpoint === 'resume' && (typeof payload.id !== 'string' || !payload.id)) return fail('invalid-id');
          try {
            await resume(endpoint === 'resume' ? payload.id : undefined);
          } catch {
            return fail('resume-failed');
          }
        } else if (endpoint !== 'snapshot') {
          return fail('unknown-method');
        }
        return { ok: true, value: snapshot() };
      });
    } catch (error) {
      ctx.logger.warn(`peak-shift: panel unavailable: ${error.message}`);
    }
  });
}
