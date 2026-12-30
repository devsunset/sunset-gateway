import { buildApp } from './app.js';

const port = Number(process.env.SAMPLE_PORT ?? 8281);
const host = process.env.HOST ?? '0.0.0.0';

const app = await buildApp();

try {
  await app.listen({ port, host });
  app.log.info(`SUNSET 샘플 서비스가 http://${host}:${port} 에서 실행 중입니다. 데모 계정은 demo / demo1234 입니다.`);
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
