/**
 * Every blob store driver against the same contract. S3 and Google Drive
 * talk to stand-in servers that speak just enough of each protocol — these
 * tests check the requests this code makes, not the real services.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createGoogleDriveBlobStore } from './gdrive';
import { createLocalBlobStore } from './local';
import { createMemoryBlobStore } from './memory';
import { createS3BlobStore } from './s3';
import { createSftpBlobStore } from './sftp';
import { startTestSftpServer } from './sftp-test-server';
import type { BlobBody, BlobStore } from './types';

const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

const bytesOf = (text: string) => new TextEncoder().encode(text);
const textOf = (body: BlobBody | null) => (body ? new Response(body).text() : null);
/** A key as the file service makes them: `{purpose}/{id}`. */
const newKey = (folder = 'attachments') => `${folder}/${crypto.randomUUID()}`;

// ── S3 stand-in: path-style PUT / GET / HEAD / DELETE on /{bucket}/{key} ──────
const s3Objects = new Map<string, { body: ArrayBuffer; type: string | null }>();
const s3Server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (!req.headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256')) {
      return new Response('unsigned', { status: 403 });
    }
    if (req.method === 'PUT') {
      s3Objects.set(path, {
        body: await req.arrayBuffer(),
        type: req.headers.get('content-type'),
      });
      return new Response(null, { status: 200 });
    }
    if (req.method === 'DELETE') {
      s3Objects.delete(path);
      return new Response(null, { status: 204 });
    }
    const object = s3Objects.get(path);
    if (!object) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    return new Response(req.method === 'HEAD' ? null : object.body, {
      headers: { 'content-length': String(object.body.byteLength) },
    });
  },
});
cleanups.push(() => s3Server.stop(true));

// ── Google Drive stand-in: token, resumable upload, download, delete ─────────
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const drive = {
  files: new Map<string, { name: string; parents: string[]; body: ArrayBuffer }>(),
  folders: new Map<string, { name: string; parents: string[] }>(),
  /** Search queries Drive was asked, in order. */
  queries: [] as string[],
  pending: new Map<string, { name: string; parents: string[] }>(),
  tokensIssued: 0,
  /** Access tokens Drive currently accepts. */
  valid: new Set<string>(),
};
const driveServer = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/token') {
      const form = new URLSearchParams(await req.text());
      if (form.get('refresh_token') !== 'refresh-1' || form.get('client_secret') !== 'secret-1') {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      const token = `access-${++drive.tokensIssued}`;
      drive.valid.add(token);
      return Response.json({ access_token: token, expires_in: 3600 });
    }
    const bearer = req.headers.get('authorization')?.replace('Bearer ', '') ?? '';
    if (!drive.valid.has(bearer)) return new Response('unauthorized', { status: 401 });

    if (url.pathname === '/upload/files' && req.method === 'POST') {
      if (url.searchParams.get('uploadType') !== 'resumable')
        return new Response('', { status: 400 });
      const session = crypto.randomUUID();
      drive.pending.set(session, (await req.json()) as { name: string; parents: string[] });
      return new Response(null, {
        headers: { location: `${url.origin}/upload/session/${session}` },
      });
    }
    if (url.pathname.startsWith('/upload/session/') && req.method === 'PUT') {
      const meta = drive.pending.get(url.pathname.split('/').pop() ?? '');
      if (!meta) return new Response('', { status: 404 });
      const id = `drive-${drive.files.size + 1}`;
      drive.files.set(id, { ...meta, body: await req.arrayBuffer() });
      return Response.json({ id });
    }
    if (url.pathname === '/api/files' && req.method === 'GET') {
      // Just the query the driver sends: `'{parent}' in parents and name = '{name}' and …`.
      const q = url.searchParams.get('q') ?? '';
      drive.queries.push(q);
      const [, parent, name] = /^'([^']*)' in parents and name = '([^']*)'/.exec(q) ?? [];
      const files = [...drive.folders]
        .filter(([, folder]) => folder.name === name && folder.parents.includes(parent ?? ''))
        .map(([id]) => ({ id }));
      return Response.json({ files });
    }
    if (url.pathname === '/api/files' && req.method === 'POST') {
      const meta = (await req.json()) as { name: string; mimeType: string; parents: string[] };
      if (meta.mimeType !== FOLDER_TYPE) return new Response('', { status: 400 });
      const id = `folder-${drive.folders.size + 1}`;
      drive.folders.set(id, { name: meta.name, parents: meta.parents });
      return Response.json({ id });
    }
    const id = url.pathname.replace('/api/files/', '');
    const file = drive.files.get(id);
    if (!file) return Response.json({ error: { code: 404 } }, { status: 404 });
    if (req.method === 'DELETE') {
      drive.files.delete(id);
      return new Response(null, { status: 204 });
    }
    if (url.searchParams.get('alt') !== 'media') return new Response('', { status: 400 });
    return new Response(file.body);
  },
});
cleanups.push(() => driveServer.stop(true));
const driveOrigin = String(driveServer.url).replace(/\/$/, '');
const newDriveStore = () =>
  createGoogleDriveBlobStore(
    {
      clientId: 'client-1',
      clientSecret: 'secret-1',
      refreshToken: 'refresh-1',
      folderId: 'folder-1',
    },
    { token: `${driveOrigin}/token`, api: `${driveOrigin}/api`, upload: `${driveOrigin}/upload` },
  );

const localDir = await mkdtemp(join(tmpdir(), 'blob-store-'));
cleanups.push(() => rm(localDir, { recursive: true, force: true }));

// ── SFTP: a real SSH server (ssh2's) serving a temporary directory ─────────────
const sftpRoot = await mkdtemp(join(tmpdir(), 'sftp-root-'));
cleanups.push(() => rm(sftpRoot, { recursive: true, force: true }));
const sftpServer = await startTestSftpServer(sftpRoot);
cleanups.push(() => sftpServer.stop());
const sftpKeyFile = join(sftpRoot, '..', `${crypto.randomUUID()}.key`);
await Bun.write(sftpKeyFile, sftpServer.clientPrivateKey);
cleanups.push(() => rm(sftpKeyFile, { force: true }));
const sftpConfig = {
  host: '127.0.0.1',
  port: sftpServer.port,
  username: sftpServer.username,
  privateKeyPath: sftpKeyFile,
  hostFingerprint: sftpServer.hostFingerprint,
  directory: '/uploads',
};

const drivers: Record<string, () => BlobStore> = {
  memory: createMemoryBlobStore,
  local: () => createLocalBlobStore(localDir),
  s3: () =>
    createS3BlobStore({
      bucket: 'uploads',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      region: 'us-east-1',
      endpoint: String(s3Server.url).replace(/\/$/, ''),
    }),
  gdrive: newDriveStore,
  sftp: () => createSftpBlobStore(sftpConfig),
};

for (const [name, create] of Object.entries(drivers)) {
  describe(`${name} blob store`, () => {
    const store = create();

    test('returns what was put, by the reference put gave', async () => {
      const ref = await store.put(newKey(), bytesOf('hello'), 'image/png');
      expect(await textOf(await store.get(ref))).toBe('hello');
    });

    test('keeps binary bytes intact', async () => {
      const bytes = new Uint8Array([0, 255, 1, 254, 0, 10, 13]);
      const ref = await store.put(newKey(), bytes, 'application/octet-stream');
      const body = await store.get(ref);
      expect(new Uint8Array(await new Response(body).arrayBuffer())).toEqual(bytes);
    });

    test('has nothing under an unknown reference', async () => {
      expect(await store.get(newKey())).toBeNull();
    });

    test('keeps the same name in two folders apart', async () => {
      const id = crypto.randomUUID();
      const a = await store.put(`attachments/${id}`, bytesOf('a'), 'image/png');
      const b = await store.put(`profile-pictures/${id}`, bytesOf('b'), 'image/png');
      expect(await textOf(await store.get(a))).toBe('a');
      expect(await textOf(await store.get(b))).toBe('b');
    });

    test('delete removes the bytes, and deleting again is not an error', async () => {
      const ref = await store.put(newKey(), bytesOf('gone'), 'image/png');
      await store.delete(ref);
      expect(await store.get(ref)).toBeNull();
      await store.delete(ref);
    });
  });
}

/** Keys a request could try to sneak a path through; none is a storage key. */
const NOT_KEYS = [
  '../escape-the-root',
  'attachments/../../escape',
  '../attachments/0123456789',
  '/etc/passwd',
  'a/b/0123456789',
  'ab/0123456789', // a folder as short as a shard directory
];

describe('local blob store', () => {
  test('never leaves the directory it was given', async () => {
    const store = createLocalBlobStore(localDir);
    for (const key of NOT_KEYS) {
      await expect(store.put(key, bytesOf('x'), 'image/png')).rejects.toThrow('not a storage key');
      expect(await store.get(key)).toBeNull();
    }
  });

  test('lays files out as {folder}/{shard}/{id}, leaving no partial file behind', async () => {
    const id = crypto.randomUUID();
    await createLocalBlobStore(localDir).put(`attachments/${id}`, bytesOf('whole'), 'image/png');
    expect(await readdir(join(localDir, 'attachments', id.slice(0, 2)))).toEqual([id]);
  });

  test('still reads a file stored before folders, at {shard}/{id}', async () => {
    const id = crypto.randomUUID();
    await Bun.write(join(localDir, id.slice(0, 2), id), 'old');
    expect(await textOf(await createLocalBlobStore(localDir).get(id))).toBe('old');
  });
});

describe('s3 blob store', () => {
  test('stores under the key — the folder a prefix — with the content type', async () => {
    const id = crypto.randomUUID();
    await drivers.s3?.().put(`attachments/${id}`, bytesOf('typed'), 'image/webp');
    expect(s3Objects.get(`/uploads/attachments/${id}`)?.type).toBe('image/webp');
  });
});

describe('google drive blob store', () => {
  test('uploads into a subfolder of the configured folder, and refers to files by Drive id', async () => {
    const id = crypto.randomUUID();
    const ref = await newDriveStore().put(`attachments/${id}`, bytesOf('in a folder'), 'image/png');
    expect(ref).toStartWith('drive-');
    const [parent] = drive.files.get(ref)?.parents ?? [];
    expect(drive.files.get(ref)?.name).toBe(id);
    expect(drive.folders.get(parent ?? '')).toEqual({ name: 'attachments', parents: ['folder-1'] });
  });

  test('makes each subfolder once, and finds it again from a new instance', async () => {
    const store = newDriveStore();
    const parentOf = (ref: string) => drive.files.get(ref)?.parents[0];
    const [a, b] = await Promise.all([
      store.put(newKey('screenshots'), bytesOf('a'), 'image/png'),
      store.put(newKey('screenshots'), bytesOf('b'), 'image/png'),
    ]);
    const queries = drive.queries.length;
    const c = await store.put(newKey('screenshots'), bytesOf('c'), 'image/png');
    expect(drive.queries.length).toBe(queries); // remembered, not looked up again
    const d = await newDriveStore().put(newKey('screenshots'), bytesOf('d'), 'image/png');
    expect(new Set([a, b, c, d].map(parentOf)).size).toBe(1);
    expect([...drive.folders.values()].filter((f) => f.name === 'screenshots')).toHaveLength(1);
  });

  test('reuses one access token across calls', async () => {
    const store = newDriveStore();
    const before = drive.tokensIssued;
    const ref = await store.put(newKey(), bytesOf('a'), 'image/png');
    await store.get(ref);
    await store.delete(ref);
    expect(drive.tokensIssued - before).toBe(1);
  });

  test('gets a new access token when Drive stops accepting the current one', async () => {
    const store = newDriveStore();
    const ref = await store.put(newKey(), bytesOf('still here'), 'image/png');
    drive.valid.clear(); // Drive revokes what it issued
    expect(await textOf(await store.get(ref))).toBe('still here');
  });

  test('says which step failed when Google turns the refresh token down', async () => {
    const store = createGoogleDriveBlobStore(
      { clientId: 'client-1', clientSecret: 'secret-1', refreshToken: 'revoked', folderId: 'f' },
      { token: `${driveOrigin}/token`, api: `${driveOrigin}/api`, upload: `${driveOrigin}/upload` },
    );
    await expect(store.get('anything')).rejects.toThrow('Google Drive token failed: HTTP 400');
  });
});

describe('sftp blob store', () => {
  test('lays files out like the local driver, under the remote directory', async () => {
    const id = crypto.randomUUID();
    await createSftpBlobStore(sftpConfig).put(`attachments/${id}`, bytesOf('remote'), 'image/png');
    const shard = join(sftpRoot, 'uploads', 'attachments', id.slice(0, 2));
    expect(await readdir(shard)).toEqual([id]); // no .partial left behind
  });

  test('still reads a file stored before folders, at {shard}/{id}', async () => {
    const id = crypto.randomUUID();
    await Bun.write(join(sftpRoot, 'uploads', id.slice(0, 2), id), 'old');
    expect(await textOf(await createSftpBlobStore(sftpConfig).get(id))).toBe('old');
  });

  test('shares one connection, and opens a new one after a drop', async () => {
    const store = createSftpBlobStore(sftpConfig);
    const before = sftpServer.connections();
    const ref = await store.put(newKey(), bytesOf('a'), 'image/png');
    await store.get(ref);
    expect(sftpServer.connections() - before).toBe(1);

    sftpServer.dropConnections();
    await Bun.sleep(50);
    expect(await textOf(await store.get(ref))).toBe('a');
    expect(sftpServer.connections() - before).toBe(2);
  });

  test('refuses a server whose host key is not the configured one', async () => {
    const store = createSftpBlobStore({
      ...sftpConfig,
      hostFingerprint: `SHA256:${'A'.repeat(43)}`,
    });
    await expect(store.get(newKey())).rejects.toThrow('not SFTP_HOST_FINGERPRINT');
  });

  test('says which key file it could not read', async () => {
    const store = createSftpBlobStore({ ...sftpConfig, privateKeyPath: '/nonexistent/key' });
    await expect(store.get(newKey())).rejects.toThrow('cannot read SFTP_PRIVATE_KEY_PATH');
  });

  test('never leaves the remote directory', async () => {
    const store = createSftpBlobStore(sftpConfig);
    for (const key of NOT_KEYS) {
      await expect(store.put(key, bytesOf('x'), 'image/png')).rejects.toThrow('not a storage key');
      expect(await store.get(key)).toBeNull();
    }
  });
});
