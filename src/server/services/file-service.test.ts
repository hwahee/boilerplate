import { describe, expect, test } from 'bun:test';

import { nowUtc } from '@shared/time';

import { silentLogger } from '../lib/log';
import { createMemoryFileRepository, MemoryStore } from '../repositories/memory';
import { createMemoryBlobStore } from '../storage/memory';
import { FileService } from './file-service';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function setup() {
  const files = createMemoryFileRepository(new MemoryStore());
  const blobs = createMemoryBlobStore();
  const service = new FileService({
    files,
    blobs,
    config: { uploadMaxBytes: 1024, cdnBaseUrl: undefined },
    log: silentLogger,
  });
  return { files, blobs, service };
}

describe('FileService', () => {
  test('stores the bytes under {purpose}/{id}, and that is the storage ref', async () => {
    const { files, blobs, service } = setup();
    const file = await service.upload({
      name: 'cat.png',
      bytes: PNG,
      ownerId: 'alice',
      purpose: 'attachments',
    });
    expect((await files.findById(file.id))?.storageRef).toBe(`attachments/${file.id}`);
    expect(await blobs.get(`attachments/${file.id}`)).not.toBeNull();
  });

  test('a file stored before folders is still found by its old storage ref', async () => {
    const { files, blobs, service } = setup();
    const id = crypto.randomUUID();
    await blobs.put(id, PNG, 'image/png'); // the old layout: a bare id
    await files.insert({
      id,
      ownerId: 'alice',
      name: 'old.png',
      contentType: 'image/png',
      size: PNG.byteLength,
      sha256: new Bun.CryptoHasher('sha256').update(PNG).digest('hex'),
      storageRef: id,
      createdAt: nowUtc(),
    });
    const { body } = await service.open(id);
    expect(new Uint8Array(await new Response(body).arrayBuffer())).toEqual(PNG);
  });
});
