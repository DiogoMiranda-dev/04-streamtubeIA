import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

export class InitiateUploadDto {
  /** Nome original do arquivo (ex.: `ferias.mp4`). Vira o título inicial do rascunho. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  file_name: string;

  /** MIME type do arquivo. Deve ser de vídeo (`video/*`). */
  @IsString()
  @MaxLength(100)
  @Matches(/^video\/[\w.+-]+$/, {
    message: 'content_type must be a video/* MIME type',
  })
  content_type: string;

  /** Tamanho do arquivo em bytes. O limite (10 GiB) é validado no service. */
  @IsInt()
  @Min(1)
  file_size_bytes: number;

  /** Título opcional; se omitido usa o nome do arquivo sem extensão. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  title?: string;
}
