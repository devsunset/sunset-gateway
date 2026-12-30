import { buildApp } from './app.js';

async function main(): Promise<void> {
  const { app, ctx } = await buildApp();
  const shutdown = async (signal: string) => {
    app.log.info({ signal }, '종료 신호 수신');
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: ctx.config.port, host: ctx.config.host });
  app.log.info(
    {
      port: ctx.config.port,
      store: ctx.status.store,
      storeFallback: ctx.status.storeFallback,
      kv: ctx.status.kv,
      kvFallback: ctx.status.kvFallback,
    },
    'SUNSET GATEWAY 코어 시작',
  );
}

main().catch((error) => {
  console.error('게이트웨이 시작 실패:', error instanceof Error ? error.message : error);
  process.exit(1);
});
