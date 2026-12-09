import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { VideoStatus } from './video-status.enum';

// bigint/numeric chegam do Postgres como string; convertemos para number na borda da entidade.
const numberTransformer = {
  to: (value?: number | null) => value,
  from: (value?: string | null) =>
    value === null || value === undefined ? null : Number(value),
};

// Metadados técnicos extraídos pelo ffprobe no worker.
export interface VideoMetadata {
  container: string | null;
  video_codec: string | null;
  audio_codec: string | null;
  width: number | null;
  height: number | null;
  bit_rate: number | null;
  frame_rate: number | null;
}

@Entity('videos')
export class Video {
  // O id é gerado na aplicação (randomUUID) para que a storage key
  // `videos/<id>/original` seja conhecida antes do INSERT.
  @PrimaryColumn('uuid')
  id: string;

  // Identificador público e único usado na URL (TD-04). Nunca exposto: o `id` interno.
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 11 })
  public_id: string;

  // Índice para listar os vídeos de um canal (FK)
  @Index()
  @Column({ type: 'uuid' })
  channel_id: string;

  @Column({ type: 'varchar', length: 255 })
  title: string;

  @Column({ type: 'varchar', length: 255 })
  original_file_name: string;

  @Column({ type: 'varchar', length: 100 })
  content_type: string;

  @Column({
    type: 'bigint',
    transformer: numberTransformer,
  })
  file_size_bytes: number;

  @Column({
    type: 'enum',
    enum: VideoStatus,
    default: VideoStatus.DRAFT,
  })
  status: VideoStatus;

  @Column({ type: 'varchar' })
  storage_key: string;

  @Column({ type: 'varchar', nullable: true })
  thumbnail_key: string | null;

  // UploadId do multipart S3; só existe enquanto o upload está em andamento.
  @Column({ type: 'varchar', nullable: true })
  upload_id: string | null;

  @Column({
    type: 'numeric',
    precision: 12,
    scale: 3,
    nullable: true,
    transformer: numberTransformer,
  })
  duration_seconds: number | null;

  @Column({ type: 'jsonb', nullable: true })
  metadata: VideoMetadata | null;

  @Column({ type: 'text', nullable: true })
  failure_reason: string | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @ManyToOne(() => Channel, (channel) => channel.videos, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'channel_id' })
  channel: Channel;
}
