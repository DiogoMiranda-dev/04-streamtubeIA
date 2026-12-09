import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

// Entry point do container `video-worker`: contexto Nest sem servidor HTTP.
// Mantém o processo vivo escutando a fila (BullMQ Worker abre conexão com o Redis).
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  // SIGTERM/SIGINT → fecha o worker BullMQ terminando o job corrente
  app.enableShutdownHooks();
  new Logger('VideoWorker').log('Video worker started — waiting for jobs');
}
void bootstrap();
