import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppContext } from '../context.js';

export function readLocalRelayHealth(context: Pick<AppContext,'db'>):boolean {
  try{
    return context.db.prepare<{ok:number}>('SELECT 1 AS ok').get()?.ok===1;
  }catch{
    return false;
  }
}

export function registerHealthRoutes(app: FastifyInstance, context: AppContext): void {
  app.get('/health', async (_request: FastifyRequest, reply: FastifyReply) => {
    const ok=readLocalRelayHealth(context);
    return reply.status(ok?200:503).send({ok});
  });

  app.get('/health/revision', async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      context.db.prepare<{ ok: number }>('SELECT 1 AS ok').get();
      return reply.status(200).send({
        ok: true,
        revision: context.config.APP_REVISION || 'development',
      });
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });
}
