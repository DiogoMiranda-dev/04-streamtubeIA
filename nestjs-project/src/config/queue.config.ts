import { registerAs } from '@nestjs/config';

// Configuração da fila (BullMQ → Redis). O host é sempre o nome do serviço do Compose.
export default registerAs('queue', () => ({
  host: process.env.REDIS_HOST || 'redis',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
}));
