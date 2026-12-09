// Contrato da fila de processamento (Events/Messages do plano).
export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const PROCESS_VIDEO_JOB = 'process-video';

// Mensagem publicada pela API e consumida pelo worker.
export interface ProcessVideoJobData {
  videoId: string;
}

// jobId determinístico por vídeo: evita jobs duplicados para o mesmo vídeo.
// (BullMQ não aceita ':' em ids customizados)
export function processVideoJobId(videoId: string): string {
  return `process-video-${videoId}`;
}
