// Ciclo de vida do vídeo (TD-05):
//   draft → processing → ready | failed,  failed → processing (reprocessamento)
//   draft → failed apenas quando o upload é rejeitado na conclusão (arquivo acima do limite)
export enum VideoStatus {
  DRAFT = 'draft',
  PROCESSING = 'processing',
  READY = 'ready',
  FAILED = 'failed',
}

// Tabela de transições permitidas. É a única fonte de verdade de quem pode virar o quê.
export const ALLOWED_TRANSITIONS: Record<VideoStatus, VideoStatus[]> = {
  [VideoStatus.DRAFT]: [VideoStatus.PROCESSING, VideoStatus.FAILED],
  [VideoStatus.PROCESSING]: [VideoStatus.READY, VideoStatus.FAILED],
  [VideoStatus.READY]: [],
  [VideoStatus.FAILED]: [VideoStatus.PROCESSING],
};
