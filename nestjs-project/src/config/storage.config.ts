import { registerAs } from '@nestjs/config';

// Configuração do object storage (S3/MinIO).
// `endpoint` é usado pelo servidor (rede Docker); `publicEndpoint` é o que o cliente enxerga
// e é usado apenas para assinar as URLs pré-assinadas de upload.
export default registerAs('storage', () => {
  const endpoint = process.env.S3_ENDPOINT || 'http://minio:9000';
  return {
    endpoint,
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT || endpoint,
    region: process.env.S3_REGION || 'us-east-1',
    accessKey: process.env.S3_ACCESS_KEY || 'streamtube',
    secretKey: process.env.S3_SECRET_KEY || 'streamtube-secret',
    bucket: process.env.S3_BUCKET || 'streamtube',
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
  };
});
