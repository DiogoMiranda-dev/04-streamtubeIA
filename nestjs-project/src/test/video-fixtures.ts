import { execFile } from 'child_process';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * Gera um MP4 REAL com ffmpeg (padrão de teste + áudio, opcionalmente com ruído
 * para ocupar espaço). Os testes de integração/e2e enviam este arquivo ao MinIO
 * e o worker o processa de verdade.
 */
export async function generateTestVideo(options: {
  seconds: number;
  width?: number;
  height?: number;
  // true → ruído forte: arquivo grande (exercita mais de uma parte do multipart)
  noisy?: boolean;
}): Promise<Buffer> {
  const { seconds, width = 320, height = 240, noisy = false } = options;
  const dir = await mkdtemp(join(tmpdir(), 'streamtube-fixture-'));
  const output = join(dir, 'fixture.mp4');
  try {
    await execFileAsync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${width}x${height}:rate=25`,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100',
      '-t',
      String(seconds),
      ...(noisy ? ['-vf', 'noise=alls=60:allf=t', '-b:v', '12M'] : []),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      '+faststart',
      output,
    ]);
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
