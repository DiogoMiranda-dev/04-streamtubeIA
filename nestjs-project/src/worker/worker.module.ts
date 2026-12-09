import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from '../channels/entities/channel.entity';
import databaseConfig from '../config/database.config';
import { envValidationSchema } from '../config/env.validation';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import { DatabaseModule } from '../database/database.module';
import { User } from '../users/entities/user.entity';
import { VideoProcessingModule } from '../video-processing/video-processing.module';

// Módulo raiz do worker: SEM controllers/HTTP. Só configuração, banco e o consumidor da fila.
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [databaseConfig, storageConfig, queueConfig, videoConfig],
      validationSchema: envValidationSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
    DatabaseModule,
    // O worker não carrega AuthModule/UsersModule, mas Video → Channel → User
    // precisam estar registradas para o TypeORM montar os metadados das relações.
    TypeOrmModule.forFeature([User, Channel]),
    VideoProcessingModule,
  ],
})
export class WorkerModule {}
