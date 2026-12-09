import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video } from './video.entity';
import { VideoStatus } from './video-status.enum';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channel: Channel;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save({
      email: 'video_owner@example.com',
      password: 'hashed',
    });
    channel = await dataSource.getRepository(Channel).save({
      name: 'owner',
      nickname: 'owner',
      user_id: user.id,
    });
  });

  let counter = 0;
  function newVideo(overrides: Partial<Video> = {}): Video {
    counter += 1;
    return videoRepository.create({
      id: crypto.randomUUID(),
      public_id: `pub${String(counter).padStart(8, '0')}`,
      channel_id: channel.id,
      title: 'My video',
      original_file_name: 'my-video.mp4',
      content_type: 'video/mp4',
      file_size_bytes: 10 * 1024 ** 3,
      storage_key: 'videos/x/original',
      ...overrides,
    });
  }

  it('should default status to draft and nullable fields to null', async () => {
    const saved = await videoRepository.save(newVideo());
    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.thumbnail_key).toBeNull();
    expect(found.upload_id).toBeNull();
    expect(found.duration_seconds).toBeNull();
    expect(found.metadata).toBeNull();
    expect(found.failure_reason).toBeNull();
    expect(found.created_at).toBeInstanceOf(Date);
    expect(found.updated_at).toBeInstanceOf(Date);
  });

  it('should round-trip a 10GiB size as a number (bigint transformer)', async () => {
    const saved = await videoRepository.save(newVideo());
    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.file_size_bytes).toBe(10 * 1024 ** 3);
    expect(typeof found.file_size_bytes).toBe('number');
  });

  it('should round-trip duration (numeric) and metadata (jsonb)', async () => {
    const metadata = {
      container: 'mov,mp4,m4a,3gp,3g2,mj2',
      video_codec: 'h264',
      audio_codec: 'aac',
      width: 1920,
      height: 1080,
      bit_rate: 5000000,
      frame_rate: 29.97,
    };
    const saved = await videoRepository.save(
      newVideo({ duration_seconds: 125.375, metadata }),
    );
    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.duration_seconds).toBe(125.375);
    expect(found.metadata).toEqual(metadata);
  });

  it('should enforce a unique public_id', async () => {
    await videoRepository.save(newVideo({ public_id: 'SAME_ID_123' }));
    await expect(
      videoRepository.save(newVideo({ public_id: 'SAME_ID_123' })),
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it('should reject public_id longer than 11 characters', async () => {
    await expect(
      videoRepository.save(newVideo({ public_id: 'A'.repeat(12) })),
    ).rejects.toThrow();
  });

  it('should reject a status outside the enum', async () => {
    await expect(
      dataSource.query(
        `INSERT INTO "videos" ("id","public_id","channel_id","title","original_file_name","content_type","file_size_bytes","status","storage_key")
         VALUES ($1,'enumcheck01',$2,'t','f','video/mp4',1,'bogus','k')`,
        [crypto.randomUUID(), channel.id],
      ),
    ).rejects.toThrow(/invalid input value for enum/i);
  });

  it('should require an existing channel (FK)', async () => {
    await expect(
      videoRepository.save(newVideo({ channel_id: crypto.randomUUID() })),
    ).rejects.toThrow(/foreign key/i);
  });

  it('should load the videos of a channel through the inverse relation', async () => {
    await videoRepository.save(newVideo());
    await videoRepository.save(newVideo());
    const loaded = await dataSource.getRepository(Channel).findOneOrFail({
      where: { id: channel.id },
      relations: { videos: true },
    });
    expect(loaded.videos).toHaveLength(2);
  });

  it('should delete the videos when the channel is deleted (ON DELETE CASCADE)', async () => {
    await videoRepository.save(newVideo());
    await dataSource.query('DELETE FROM "channels" WHERE id = $1', [
      channel.id,
    ]);
    expect(await videoRepository.count()).toBe(0);
  });
});
