import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { SignPartsDto } from './dto/sign-parts.dto';
import {
  InitiateUploadResponseDto,
  SignPartsResponseDto,
  VideoResponseDto,
} from './dto/video-responses.dto';
import { VideoDelivery, VideosService } from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  // --- Upload (autenticado, só o dono) --------------------------------------

  @ApiBearerAuth()
  @Post('uploads')
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      'Pre-registers the video as a draft and opens an S3 multipart upload. The file itself never goes through the API: the client uploads each part directly to the storage using the presigned URLs from `POST /videos/:id/uploads/parts`.',
  })
  @ApiResponse({ status: 201, type: InitiateUploadResponseDto })
  @ApiResponse({ status: 413, description: 'VIDEO_TOO_LARGE (limit: 10 GiB)' })
  initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  // Muitas partes (até 160 por vídeo de 10 GiB) → não sujeito ao throttling global.
  @ApiBearerAuth()
  @SkipThrottle()
  @Post(':id/uploads/parts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get presigned URLs to upload parts (PUT)' })
  @ApiResponse({ status: 200, type: SignPartsResponseDto })
  signParts(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SignPartsDto,
  ): Promise<SignPartsResponseDto> {
    return this.videosService.signParts(user.sub, id, dto.part_numbers);
  }

  @ApiBearerAuth()
  @Post(':id/uploads/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Complete the upload and start processing',
    description:
      'Assembles the parts in the storage, moves the video to `processing` and publishes the job to the queue (202: processing is asynchronous).',
  })
  @ApiResponse({ status: 202, type: VideoResponseDto })
  completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<VideoResponseDto> {
    return this.videosService.completeUpload(user.sub, id, dto);
  }

  @ApiBearerAuth()
  @Delete(':id/uploads')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Abort an in-progress upload and discard the draft',
  })
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.videosService.abortUpload(user.sub, id);
  }

  @ApiBearerAuth()
  @Post(':id/reprocess')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Re-enqueue the processing of a failed video' })
  @ApiResponse({ status: 202, type: VideoResponseDto })
  reprocess(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<VideoResponseDto> {
    return this.videosService.reprocess(user.sub, id);
  }

  @ApiBearerAuth()
  @Get(':id')
  @ApiOperation({
    summary: 'Get one of my videos (status, metadata, URLs)',
    description:
      'Use it to poll the status: draft → processing → ready | failed.',
  })
  @ApiResponse({ status: 200, type: VideoResponseDto })
  getOwned(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<VideoResponseDto> {
    return this.videosService.getOwned(user.sub, id);
  }

  // --- Entrega pública (acesso anônimo; só vídeos `ready`) -----------------

  @Public()
  @SkipThrottle()
  @Get(':publicId/stream')
  @ApiOperation({
    summary: 'Stream the video (supports HTTP Range → 206 Partial Content)',
  })
  async stream(
    @Param('publicId') publicId: string,
    @Headers('range') range: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.send(
      res,
      await this.videosService.streamVideo(publicId, range),
    );
  }

  @Public()
  @SkipThrottle()
  @Get(':publicId/download')
  @ApiOperation({ summary: 'Download the original video file' })
  async download(
    @Param('publicId') publicId: string,
    @Headers('range') range: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.send(
      res,
      await this.videosService.downloadVideo(publicId, range),
    );
  }

  @Public()
  @SkipThrottle()
  @Get(':publicId/thumbnail')
  @ApiOperation({ summary: 'Get the generated thumbnail (JPEG)' })
  async thumbnail(
    @Param('publicId') publicId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.send(res, await this.videosService.getThumbnail(publicId));
  }

  // Aplica status/headers e encadeia o stream do storage na resposta HTTP.
  private send(res: Response, delivery: VideoDelivery): StreamableFile {
    res.status(delivery.status);
    res.set(delivery.headers);
    // Se o player cancelar (seek/fechar aba), libera a conexão com o storage
    res.on('close', () => delivery.body.destroy());
    return new StreamableFile(delivery.body);
  }
}
