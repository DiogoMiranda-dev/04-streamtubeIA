import type { VideoMetadata } from '../entities/video.entity';
import { VideoStatus } from '../entities/video-status.enum';

export class InitiateUploadResponseDto {
  video_id: string;
  public_id: string;
  status: VideoStatus;
  /** Tamanho de cada parte; o cliente deve fatiar o arquivo com este tamanho (exceto a última). */
  part_size_bytes: number;
  part_count: number;
}

export class PresignedPartDto {
  part_number: number;
  url: string;
}

export class SignPartsResponseDto {
  expires_in_seconds: number;
  parts: PresignedPartDto[];
}

export class VideoResponseDto {
  id: string;
  public_id: string;
  title: string;
  status: VideoStatus;
  original_file_name: string;
  content_type: string;
  file_size_bytes: number;
  duration_seconds: number | null;
  metadata: VideoMetadata | null;
  failure_reason: string | null;
  /** Caminhos relativos da API; só presentes quando o vídeo está `ready`. */
  stream_url: string | null;
  download_url: string | null;
  thumbnail_url: string | null;
  created_at: Date;
  updated_at: Date;
}
