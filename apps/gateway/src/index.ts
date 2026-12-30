import { buildApp } from './app.js';

async function main(): Promise<void> {
  const { app, ctx } = await buildApp();
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal, inFlight: ctx.inFlight }, '종료 신호 수신: 진행 중 요청 완료 대기');
    // 새 연결을 받지 않고 진행 중 요청이 끝나면 종료합니다.
    // 30초를 넘기면 남은 연결을 강제 종료합니다(무한 대기 방지).
    const forceTimer = setTimeout(() => {
      app.log.warn({ inFlight: ctx.inFlight }, '종료 대기 시간 초과: 연결 강제 종료');
      app.server.closeAllConnections?.();
    }, 30000);
    forceTimer.unref?.();
    try {
      await app.close();
    } finally {
      clearTimeout(forceTimer);
    }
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
