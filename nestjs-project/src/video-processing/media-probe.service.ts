import { Injectable } from '@nestjs/common';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { VideoMetadata } from '../videos/entities/video.entity';

const execFileAsync = promisify(execFile);

// Limites de segurança: ffprobe/ffmpeg em arquivo corrompido não pode ficar pendurado
const PROBE_TIMEOUT_MS = 5 * 60 * 1000;
const THUMBNAIL_TIMEOUT_MS = 5 * 60 * 1000;
const THUMBNAIL_MAX_BYTES = 20 * 1024 * 1024;
const THUMBNAIL_WIDTH = 640;

export interface ProbeResult {
  durationSeconds: number;
  metadata: VideoMetadata;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
}

interface FfprobeOutput {
  format?: { duration?: string; format_name?: string; bit_rate?: string };
  streams?: FfprobeStream[];
}

// Erro de conteúdo (arquivo não é um vídeo legível) — o worker registra como falha.
export class InvalidMediaError extends Error {}

/**
 * Encapsula ffprobe/ffmpeg. Usa `execFile` com array de argumentos (sem shell),
 * então nenhum valor pode virar injeção de comando. A entrada é uma URL HTTP
 * (presigned GET): o ffmpeg lê só os trechos necessários via Range, sem baixar o arquivo.
 */
@Injectable()
export class MediaProbeService {
  async probe(inputUrl: string): Promise<ProbeResult> {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          inputUrl,
        ],
        { timeout: PROBE_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 },
      ));
    } catch (error) {
      throw new InvalidMediaError(
        `ffprobe failed: ${this.shortMessage(error)}`,
      );
    }

    const data = JSON.parse(stdout) as FfprobeOutput;
    const video = data.streams?.find((s) => s.codec_type === 'video');
    const audio = data.streams?.find((s) => s.codec_type === 'audio');
    const duration = Number(data.format?.duration);

    if (!video) throw new InvalidMediaError('File has no video stream');
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new InvalidMediaError('Could not determine the video duration');
    }

    return {
      durationSeconds: Math.round(duration * 1000) / 1000,
      metadata: {
        container: data.format?.format_name ?? null,
        video_codec: video.codec_name ?? null,
        audio_codec: audio?.codec_name ?? null,
        width: video.width ?? null,
        height: video.height ?? null,
        bit_rate: data.format?.bit_rate ? Number(data.format.bit_rate) : null,
        frame_rate: this.parseFrameRate(video.avg_frame_rate),
      },
    };
  }

  /**
   * Extrai UM frame em `seekSeconds` como JPEG (largura 640, mantém proporção).
   * A saída vai para o stdout (pipe), sem arquivo temporário.
   */
  async generateThumbnail(
    inputUrl: string,
    seekSeconds: number,
  ): Promise<Buffer> {
    try {
      const { stdout } = await execFileAsync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-ss',
          seekSeconds.toFixed(3),
          '-i',
          inputUrl,
          '-frames:v',
          '1',
          '-vf',
          `scale=${THUMBNAIL_WIDTH}:-2`,
          '-f',
          'image2pipe',
          '-c:v',
          'mjpeg',
          '-q:v',
          '3',
          'pipe:1',
        ],
        {
          timeout: THUMBNAIL_TIMEOUT_MS,
          maxBuffer: THUMBNAIL_MAX_BYTES,
          encoding: 'buffer',
        },
      );
      if (stdout.length === 0) {
        throw new InvalidMediaError('ffmpeg produced an empty thumbnail');
      }
      return stdout;
    } catch (error) {
      if (error instanceof InvalidMediaError) throw error;
      throw new InvalidMediaError(`ffmpeg failed: ${this.shortMessage(error)}`);
    }
  }

  // Frame escolhido: 10% da duração, entre 1s e (duração - 0.1s); clipes curtos usam 0.
  thumbnailSecond(durationSeconds: number): number {
    if (durationSeconds <= 1) return 0;
    return Math.min(
      Math.max(durationSeconds * 0.1, 1),
      Math.max(durationSeconds - 0.1, 0),
    );
  }

  private parseFrameRate(value: string | undefined): number | null {
    if (!value) return null;
    const [num, den] = value.split('/').map(Number);
    if (!num || !den) return null;
    return Math.round((num / den) * 100) / 100;
  }

  private shortMessage(error: unknown): string {
    const e = error as { stderr?: string | Buffer; message?: string };
    const text =
      (e.stderr ? e.stderr.toString() : e.message) ?? 'unknown error';
    // Mensagem de erro do ffmpeg pode conter a URL presigned (com assinatura): remove
    return text
      .replace(/https?:\/\/\S+/g, '<url>')
      .trim()
      .slice(0, 500);
  }
}
