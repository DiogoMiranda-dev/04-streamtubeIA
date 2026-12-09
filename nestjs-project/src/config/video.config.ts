import { registerAs } from '@nestjs/config';

// Regras de negócio configuráveis do módulo de vídeos.
export default registerAs('video', () => ({
  // Limite de 10 GiB por vídeo (requisito da fase)
  maxSizeBytes: parseInt(process.env.VIDEO_MAX_SIZE_BYTES || '10737418240', 10),
  // Tamanho de cada parte do multipart upload: 64 MiB → 10 GiB = 160 partes (limite S3: 10.000)
  uploadPartSizeBytes: parseInt(
    process.env.VIDEO_UPLOAD_PART_SIZE_BYTES || '67108864',
    10,
  ),
  processingAttempts: parseInt(
    process.env.VIDEO_PROCESSING_ATTEMPTS || '3',
    10,
  ),
  processingBackoffMs: parseInt(
    process.env.VIDEO_PROCESSING_BACKOFF_MS || '5000',
    10,
  ),
}));
