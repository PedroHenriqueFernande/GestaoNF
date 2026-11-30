import { S3Client } from '@aws-sdk/client-s3';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { InvalidStoredContent, R2StorageService } from '../src/files/r2-storage.service.js';

const image = Buffer.from('RIFF----WEBP', 'ascii');
const calls: { method: string | undefined; ifMatch: string | undefined }[] = [];
const server = createServer((request, reply) => {
  calls.push({ method: request.method, ifMatch: request.headers['if-match'] });
  const url = request.url ?? '';
  if (url.includes('/pending-response')) return;
  const wrongMime = url.includes('/wrong-mime');
  reply.writeHead(200, { 'content-type': wrongMime ? 'text/plain' : 'image/webp', 'content-length': image.length });
  reply.end(image);
});

let storage: R2StorageService;
let client: S3Client;

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = server.address();
  if (!endpoint || typeof endpoint === 'string') throw new Error('Servidor de storage de teste indisponível');
  vi.stubEnv('R2_ENABLED', 'false');
  storage = new R2StorageService();
  client = new S3Client({
    region: 'auto', endpoint: `http://127.0.0.1:${endpoint.port}`, forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' },
  });
  vi.spyOn(storage, 'requireClient').mockReturnValue(client);
});

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  client?.destroy();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
});

describe('leitura de objetos finais do R2', () => {
  it('lê o objeto final em um GET e mantém If-Match na leitura de uploads', async () => {
    const start = calls.length;
    await expect(storage.readFinalObject('bucket-teste', 'logo-128.webp', image.length, 'image/webp', 2000)).resolves.toEqual(image);
    expect(calls.slice(start)).toEqual([{ method: 'GET', ifMatch: undefined }]);
    await expect(storage.read('bucket-teste', 'logo-128.webp', '"etag-teste"', image.length)).resolves.toMatchObject({ body: image });
    expect(calls.at(-1)).toEqual({ method: 'GET', ifMatch: '"etag-teste"' });
  });

  it('recusa a miniatura de MIME ou tamanho diferente dos metadados', async () => {
    await expect(storage.readFinalObject('bucket-teste', 'wrong-mime', image.length, 'image/webp', 2000)).rejects.toBeInstanceOf(InvalidStoredContent);
    await expect(storage.readFinalObject('bucket-teste', 'logo-128.webp', image.length - 1, 'image/webp', 2000)).rejects.toBeInstanceOf(InvalidStoredContent);
    await expect(storage.readFinalObject('bucket-teste', 'logo-128.webp', image.length + 1, 'image/webp', 2000)).rejects.toBeInstanceOf(InvalidStoredContent);
  });

  it('encerra a leitura quando o servidor não responde dentro do prazo', async () => {
    await expect(storage.readFinalObject('bucket-teste', 'pending-response', image.length, 'image/webp', 100))
      .rejects.toMatchObject({ name: 'TimeoutError' });
  });
});
