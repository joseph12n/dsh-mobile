import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  PROTOCOL_VERSION,
  WEBSOCKET_PATH,
  parseServerMessage,
} from '@deepseekharness-mobile/protocol';
import type { ServerMessage } from '@deepseekharness-mobile/protocol';
import { DeviceRegistry, type DevicePersistence, type StoredDevice } from './core/devices.js';
import { PairingService } from './core/pairing.js';
import {
  reapIdleClients,
  startCompanionServer,
  type RunningServer,
  type ServerDeps,
} from './server.js';

class MemoryPersistence implements DevicePersistence {
  devices: StoredDevice[] = [];
  load(): StoredDevice[] {
    return this.devices;
  }
  save(devices: StoredDevice[]): void {
    this.devices = devices;
  }
}

let running: RunningServer;
let base: string;
let pairing: PairingService;
let code = '';

beforeAll(async () => {
  pairing = new PairingService();
  const devices = new DeviceRegistry({ persistence: new MemoryPersistence() });

  running = await startCompanionServer({
    pairing,
    devices,
    port: 0,
    publicUrl: 'https://maquina.tailnet.ts.net',
    capabilities: ['reply.send'],
    report: () => ({
      timestamp: 'test',
      serviceNames: [],
      serviceDetails: [],
      services: {},
      sessionCount: 0,
      sessions: [],
      injectionCandidates: {},
    }),
  });

  base = `127.0.0.1:${running.port}`;
  code = pairing.issue().code;
});

afterAll(async () => {
  await running.close();
});

interface TestClient {
  send(payload: unknown): void;
  next(timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
}

async function openClient(port?: number): Promise<TestClient> {
  const target = port ?? running.port;
  const socket = new WebSocket(`ws://127.0.0.1:${target}${WEBSOCKET_PATH}`);
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(value: Record<string, unknown>) => void> = [];

  socket.on('message', (data: Buffer) => {
    const parsed = parseServerMessage(data.toString('utf8'));
    if (!parsed) throw new Error(`respuesta fuera de contrato: ${data.toString('utf8')}`);
    const waiter = waiters.shift();
    if (waiter) waiter(parsed as Record<string, unknown>);
    else queue.push(parsed as Record<string, unknown>);
  });

  await once(socket, 'open');

  return {
    send(payload) {
      socket.send(JSON.stringify(payload));
    },
    next(timeoutMs = 3000) {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout esperando respuesta')), timeoutMs);
        waiters.push((value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    },
    close() {
      socket.close();
    },
  };
}

function hello(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: PROTOCOL_VERSION, id: 'hello', at: Date.now(), type: 'hello', proto: 1, ...extra };
}

function nextClose(url: string, timeoutMs = 2000): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('timeout esperando el cierre'));
    }, timeoutMs);
    socket.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    socket.on('error', () => undefined);
  });
}

type TestServer = Awaited<ReturnType<typeof startCompanionServer>>;

async function pairClient(
  server: TestServer,
  code: string,
  deviceName: string,
): Promise<{ client: TestClient; paired: Record<string, unknown> }> {
  const client = await openClient(server.port);
  client.send(hello());
  await client.next();
  client.send({
    v: PROTOCOL_VERSION,
    id: `pair-${deviceName}`,
    at: Date.now(),
    type: 'pair.redeem',
    code,
    deviceName,
    platform: 'node',
  });
  const paired = await client.next();
  expect(paired['type']).toBe('pair.ok');
  return { client, paired };
}

async function hostWith(
  deps: Pick<
    ServerDeps,
    | 'listCommands'
    | 'runCommand'
    | 'readActivity'
    | 'limits'
    | 'listProviders'
    | 'testProvider'
    | 'connectProvider'
    | 'disconnectProvider'
    | 'pushPublicKey'
    | 'subscribePush'
    | 'unsubscribePush'
    | 'removePushForDevice'
  >,
): Promise<{ server: TestServer; pairing: PairingService }> {
  const pairing = new PairingService();
  const server = await startCompanionServer({
    pairing,
    devices: new DeviceRegistry({ persistence: new MemoryPersistence() }),
    port: 0,
    ...deps,
  });
  return { server, pairing };
}

function getWithHostResponse(
  port: number,
  path: string,
  host: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { ...extraHeaders, host } },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on('error', reject);
    request.end();
  });
}

async function getWithHost(
  port: number,
  path: string,
  host: string,
  extraHeaders: Record<string, string> = {},
): Promise<string> {
  return (await getWithHostResponse(port, path, host, extraHeaders)).body;
}

describe('superficie HTTP', () => {
  it('responde /health con el protocolo y los dispositivos', async () => {
    const response = await fetch(`http://${base}/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; proto: number; devices: number };
    expect(body.ok).toBe(true);
    expect(body.proto).toBe(PROTOCOL_VERSION);
    expect(body.devices).toBe(0);
  });

  it('sirve la PWA cuando hay raíz web', async () => {
    const webRoot = mkdtempSync(join(tmpdir(), 'dsh-mobile-serve-'));
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>DSH Mobile</title>');

    const withWeb = await startCompanionServer({
      pairing: new PairingService(),
      devices: new DeviceRegistry({ persistence: new MemoryPersistence() }),
      port: 0,
      webRoot,
    });

    try {
      const origin = `http://127.0.0.1:${withWeb.port}`;

      const index = await fetch(`${origin}/`);
      expect(index.status).toBe(200);
      expect(await index.text()).toContain('DSH Mobile');
      expect(index.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(index.headers.get('x-frame-options')).toBe('DENY');

      const deep = await fetch(`${origin}/sesiones/abc`);
      expect(deep.status).toBe(200);

      expect((await fetch(`${origin}/health`)).status).toBe(200);
    } finally {
      await withWeb.close();
    }
  });

  it('sirve el QR de emparejamiento como página', async () => {
    const html = await (await fetch(`http://${base}/pair`)).text();
    expect(html).toContain('data:image/png;base64,');
    expect(html).toContain('#/pair');
    expect(html).toContain('https://maquina.tailnet.ts.net');
  });

  it('añade cabeceras de seguridad a la API y a la página de pairing', async () => {
    for (const path of ['/health', '/pair']) {
      const response = await fetch(`http://${base}${path}`);
      expect(response.headers.get('content-security-policy'), path).toContain(
        "frame-ancestors 'none'",
      );
      expect(response.headers.get('x-frame-options'), path).toBe('DENY');
      expect(response.headers.get('referrer-policy'), path).toBe('no-referrer');
      expect(response.headers.get('x-content-type-options'), path).toBe('nosniff');
    }
  });

  it('el QR usa el origen público aunque la página se abra por loopback', async () => {
    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: new DeviceRegistry({ persistence: new MemoryPersistence() }),
      port: 0,
      publicOrigin: () => 'https://maquina.tailnet.ts.net',
    });

    try {
      const local = await fetch(`http://127.0.0.1:${server.port}/pair`);
      expect(local.status).toBe(200);
      const localHtml = await local.text();
      expect(localHtml).toContain('https://maquina.tailnet.ts.net');
      expect(localHtml).not.toContain('will not work from a phone');

      const healthRaw = await getWithHost(server.port, '/health', '127.0.0.1');
      const health = JSON.parse(healthRaw) as {
        origin?: string;
        warning?: string;
        warningSeverity?: string;
      };
      expect(health.origin).toContain('127.0.0.1');
      expect(health.warning).toContain('phone');
      expect(health.warningSeverity).toBe('blocking');
    } finally {
      await server.close();
    }
  });

  it('no emite códigos cuando el Host no es loopback', async () => {
    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: new DeviceRegistry({ persistence: new MemoryPersistence() }),
      port: 0,
      publicOrigin: () => 'https://maquina.tailnet.ts.net',
    });

    try {
      const tailnet = await getWithHostResponse(server.port, '/pair', 'maquina.tailnet.ts.net');
      expect(tailnet.status).toBe(403);
      expect(tailnet.body).not.toContain('data:image/png;base64,');
      expect(tailnet.body).toContain('127.0.0.1');

      for (const host of ['a b', 'ejemplo:99999', '[::1', 'http://']) {
        const response = await getWithHostResponse(server.port, '/pair', host);
        expect(response.status, host).toBe(421);
        expect(response.body, host).not.toContain('data:image/png;base64,');
      }

      const health = await fetch(`http://127.0.0.1:${server.port}/health`);
      expect(health.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('avisa cuando el origen público no es HTTPS', async () => {
    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: new DeviceRegistry({ persistence: new MemoryPersistence() }),
      port: 0,
      publicOrigin: () => 'http://maquina.tailnet.ts.net',
    });

    try {
      const html = await (await fetch(`http://127.0.0.1:${server.port}/pair`)).text();
      expect(html).toContain('http://maquina.tailnet.ts.net');
      expect(html).toContain('will not be able to install it');
      expect(html).not.toContain('will not work from a phone');
    } finally {
      await server.close();
    }
  });

  it('solo entrega /probe por loopback', async () => {
    const local = await fetch(`http://127.0.0.1:${running.port}/probe`);
    expect(local.status).toBe(200);

    const remote = await getWithHostResponse(running.port, '/probe', 'maquina.tailnet.ts.net');
    expect(remote.status).toBe(403);
    expect(remote.body).not.toContain('sessionCount');
  });

  it('devuelve 404 en una ruta desconocida', async () => {
    expect((await fetch(`http://${base}/no-existe`)).status).toBe(404);
  });

  it('rechaza un Host que no es loopback ni el origen público', async () => {
    const rejected = await getWithHostResponse(running.port, '/health', 'evil.example');
    expect(rejected.status).toBe(421);

    const allowed = await getWithHostResponse(running.port, '/health', 'maquina.tailnet.ts.net');
    expect(allowed.status).toBe(200);
  });
});

describe('contrato sobre WebSocket', () => {
  it('rechaza un Origin ajeno y acepta el mismo origen', async () => {
    const url = `ws://127.0.0.1:${running.port}${WEBSOCKET_PATH}`;

    const rejected = await new Promise<boolean>((resolve) => {
      const socket = new WebSocket(url, { origin: 'https://evil.example' });
      socket.on('open', () => {
        socket.close();
        resolve(false);
      });
      socket.on('error', () => resolve(true));
    });
    expect(rejected).toBe(true);

    const accepted = new WebSocket(url, {
      origin: `http://127.0.0.1:${running.port}`,
    });
    await once(accepted, 'open');
    accepted.close();
  });

  it('responde ping con pong conservando el id', async () => {
    const client = await openClient();
    client.send({ v: PROTOCOL_VERSION, id: 'p1', at: Date.now(), type: 'ping' });
    const response = await client.next();
    expect(response['type']).toBe('pong');
    expect(response['id']).toBe('p1');
    client.close();
  });

  it('acepta hello sin token y no entrega dispositivo', async () => {
    const client = await openClient();
    client.send(hello());
    const response = await client.next();
    expect(response['type']).toBe('hello.ok');
    expect(response['device']).toBeUndefined();
    client.close();
  });

  it('rechaza una versión de protocolo desconocida', async () => {
    const client = await openClient();
    client.send({ ...hello(), proto: 999 });
    const response = await client.next();
    expect(response['type']).toBe('error');
    expect(response['code']).toBe('proto-unsupported');
    client.close();
  });

  it('rechaza un marco fuera de contrato', async () => {
    const client = await openClient();
    client.send({ hola: 'mundo' });
    const response = await client.next();
    expect(response['code']).toBe('bad-request');
    client.close();
  });

  it('exige hello antes de emparejar', async () => {
    const client = await openClient();
    client.send({
      v: PROTOCOL_VERSION,
      id: 'r1',
      at: Date.now(),
      type: 'pair.redeem',
      code,
      deviceName: 'Pixel',
      platform: 'android',
    });
    const response = await client.next();
    expect(response['code']).toBe('auth-required');
    client.close();
  });

  it('exige emparejamiento para los comandos de sesión', async () => {
    const client = await openClient();
    client.send(hello());
    await client.next();
    client.send({ v: PROTOCOL_VERSION, id: 's1', at: Date.now(), type: 'sessions.list' });
    const response = await client.next();
    expect(response['code']).toBe('auth-required');
    client.close();
  });

  it('rechaza un token inválido', async () => {
    const client = await openClient();
    client.send(hello({ deviceToken: 'inventado' }));
    const response = await client.next();
    expect(response['code']).toBe('auth-invalid');
    client.close();
  });
});

describe('difusión a los dispositivos emparejados', () => {
  it('solo llega a quien tiene dispositivo', async () => {
    const localPairing = new PairingService();
    const server = await startCompanionServer({
      pairing: localPairing,
      devices: new DeviceRegistry({ persistence: new MemoryPersistence() }),
      port: 0,
    });
    const localCode = localPairing.issue().code;

    const paired = await openClient(server.port);
    paired.send(hello());
    await paired.next();
    paired.send({
      v: PROTOCOL_VERSION,
      id: 'pair-broadcast',
      at: Date.now(),
      type: 'pair.redeem',
      code: localCode,
      deviceName: 'Difusión',
      platform: 'node',
    });
    expect((await paired.next())['type']).toBe('pair.ok');

    const stranger = await openClient(server.port);

    const frame: ServerMessage = {
      v: PROTOCOL_VERSION,
      id: 'broadcast-1',
      at: Date.now(),
      type: 'question.settled',
      callId: 'call-broadcast',
      sessionId: 'session-broadcast',
    };
    server.broadcast(frame);

    const delivered = await paired.next();
    expect(delivered['type']).toBe('question.settled');
    expect(delivered['callId']).toBe('call-broadcast');
    await expect(stranger.next(200)).rejects.toThrow('timeout');

    paired.close();
    stranger.close();
    await server.close();
  });
});

describe('comandos sobre el WebSocket', () => {
  it('lista y ejecuta a través del host', async () => {
    const { server, pairing } = await hostWith({
      listCommands: (sessionId) => [{ name: 'plan', description: `plan para ${sessionId}` }],
      runCommand: async ({ line }) => ({
        ok: true,
        result: { kind: 'success', text: `eco ${line}` },
      }),
    });
    const { client } = await pairClient(server, pairing.issue().code, 'Comandos');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'commands-list',
      at: Date.now(),
      type: 'commands.list',
      sessionId: 'session-1',
    });
    const listed = await client.next();
    expect(listed['type']).toBe('commands.ok');
    expect(listed['commands']).toEqual([{ name: 'plan', description: 'plan para session-1' }]);

    client.send({
      v: PROTOCOL_VERSION,
      id: 'command-run',
      at: Date.now(),
      type: 'command.run',
      sessionId: 'session-1',
      line: '/plan revisa',
    });
    const ran = await client.next();
    expect(ran['type']).toBe('command.ok');
    expect(ran['kind']).toBe('success');
    expect(ran['text']).toBe('eco /plan revisa');

    client.close();
    await server.close();
  });

  it('devuelve el error del host al ejecutar', async () => {
    const { server, pairing } = await hostWith({
      runCommand: async () => ({
        ok: false,
        code: 'bad-request',
        message: 'Ese comando no está permitido.',
      }),
    });
    const { client } = await pairClient(server, pairing.issue().code, 'Comandos');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'command-error',
      at: Date.now(),
      type: 'command.run',
      sessionId: 'session-1',
      line: '/plan',
    });
    const response = await client.next();
    expect(response['type']).toBe('error');
    expect(response['code']).toBe('bad-request');
    expect(response['message']).toBe('Ese comando no está permitido.');

    client.close();
    await server.close();
  });
});

describe('actividad sobre el WebSocket', () => {
  it('devuelve la meta y las tareas de la sesión', async () => {
    const { server, pairing } = await hostWith({
      readActivity: async (sessionId) => ({
        goal: {
          objective: `Mejorar ${sessionId}`,
          phase: 'active',
          roundsStarted: 6,
          maxRounds: 256,
        },
        subagents: [],
        todos: { open: 1, total: 2, items: [{ content: 'Pintar', status: 'pending' }] },
      }),
    });
    const { client } = await pairClient(server, pairing.issue().code, 'Actividad');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'activity-1',
      at: Date.now(),
      type: 'session.activity',
      sessionId: 'session-1',
    });
    const response = await client.next();

    expect(response['type']).toBe('activity.ok');
    expect(response['sessionId']).toBe('session-1');
    expect(response['activity']).toMatchObject({
      goal: { objective: 'Mejorar session-1', phase: 'active', roundsStarted: 6 },
      todos: { open: 1, total: 2 },
    });

    client.close();
    await server.close();
  });
});

describe('dispositivos sobre el WebSocket', () => {
  it('lista, revoca y corta los sockets del revocado', async () => {
    const { server, pairing } = await hostWith({});
    const { client: alice } = await pairClient(server, pairing.issue().code, 'Alice');
    const { client: bob, paired: bobPaired } = await pairClient(
      server,
      pairing.issue().code,
      'Bob',
    );
    const bobToken = bobPaired['deviceToken'] as string;

    alice.send({ v: PROTOCOL_VERSION, id: 'devices-list', at: Date.now(), type: 'devices.list' });
    const listed = await alice.next();
    expect(listed['type']).toBe('devices.ok');
    const devices = listed['devices'] as Array<{ id: string; name: string }>;
    const bobDevice = devices.find((device) => device.name === 'Bob');
    expect(bobDevice).toBeDefined();

    alice.send({
      v: PROTOCOL_VERSION,
      id: 'device-revoke',
      at: Date.now(),
      type: 'devices.revoke',
      deviceId: bobDevice?.id,
    });
    const revoked = await alice.next();
    expect(revoked['type']).toBe('devices.revoked');
    expect(revoked['deviceId']).toBe(bobDevice?.id);

    const changed = await alice.next();
    expect(changed['type']).toBe('devices.changed');
    expect(
      (changed['devices'] as Array<{ name: string }>).some((device) => device.name === 'Bob'),
    ).toBe(false);

    const bobFrame = await bob.next();
    expect(bobFrame['type']).toBe('devices.revoked');
    await expect(bob.next(200)).rejects.toThrow('timeout');

    const again = await openClient(server.port);
    again.send(hello({ deviceToken: bobToken }));
    const response = await again.next();
    expect(response['type']).toBe('error');
    expect(response['code']).toBe('auth-invalid');
    again.close();

    alice.close();
    await server.close();
  });

  it('revoca el propio dispositivo y cierra la conexión', async () => {
    const { server, pairing } = await hostWith({});
    const { client, paired } = await pairClient(server, pairing.issue().code, 'Self');
    const device = paired['device'] as { id: string };

    client.send({
      v: PROTOCOL_VERSION,
      id: 'self-revoke',
      at: Date.now(),
      type: 'devices.revoke',
      deviceId: device.id,
    });
    const revoked = await client.next();
    expect(revoked['type']).toBe('devices.revoked');
    await expect(client.next(200)).rejects.toThrow('timeout');

    client.close();
    await server.close();
  });

  it('rechaza un id desconocido', async () => {
    const { server, pairing } = await hostWith({});
    const { client } = await pairClient(server, pairing.issue().code, 'Unknown');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'unknown-revoke',
      at: Date.now(),
      type: 'devices.revoke',
      deviceId: 'missing',
    });
    const response = await client.next();
    expect(response['type']).toBe('error');
    expect(response['code']).toBe('not-found');

    client.close();
    await server.close();
  });
});

describe('límites del servidor', () => {
  const url = (port: number): string => `ws://127.0.0.1:${port}${WEBSOCKET_PATH}`;

  it('cierra la conexión extra cuando se alcanza el tope', async () => {
    const { server } = await hostWith({ limits: { maxConnections: 1 } });
    const authorized = await openClient(server.port);
    authorized.send(hello());
    await authorized.next();

    await expect(nextClose(url(server.port))).resolves.toBe(1013);

    authorized.send({ v: PROTOCOL_VERSION, id: 'ping-limit', at: Date.now(), type: 'ping' });
    expect((await authorized.next())['type']).toBe('pong');

    authorized.close();
    await server.close();
  });

  it('cierra una conexión que no saluda a tiempo', async () => {
    const { server } = await hostWith({ limits: { handshakeTimeoutMs: 60 } });
    await expect(nextClose(url(server.port))).resolves.toBe(1008);
    await server.close();
  });

  it('rechaza emparejar por encima del tope de dispositivos', async () => {
    const { server, pairing } = await hostWith({ limits: { maxDevices: 1 } });
    const { client: first } = await pairClient(server, pairing.issue().code, 'First');

    const second = await openClient(server.port);
    second.send(hello());
    await second.next();
    second.send({
      v: PROTOCOL_VERSION,
      id: 'pair-over-limit',
      at: Date.now(),
      type: 'pair.redeem',
      code: pairing.issue().code,
      deviceName: 'Second',
      platform: 'node',
    });
    const response = await second.next();
    expect(response['type']).toBe('error');
    expect(response['code']).toBe('denied');

    first.close();
    second.close();
    await server.close();
  });

  it('reapIdleClients termina a los que no responden y hace ping a los vivos', () => {
    const alive = new WeakSet<object>();
    const live = { ping: vi.fn(), terminate: vi.fn() };
    const dead = { ping: vi.fn(), terminate: vi.fn() };
    alive.add(live);

    reapIdleClients([live, dead], alive);

    expect(live.ping).toHaveBeenCalledTimes(1);
    expect(live.terminate).not.toHaveBeenCalled();
    expect(alive.has(live)).toBe(false);
    expect(dead.terminate).toHaveBeenCalledTimes(1);
  });
});

describe('proveedores sobre el WebSocket', () => {
  it('lista, prueba, conecta y desconecta sin devolver la clave', async () => {
    const key = 'sk-test-12345';
    const { server, pairing } = await hostWith({
      listProviders: async () => [
        {
          id: 'opencode',
          name: 'OpenCode',
          configured: true,
          credential: 'missing',
          action: 'add-key',
        },
      ],
      testProvider: async ({ provider }) => ({ provider, ok: true, code: 'ok' }),
      connectProvider: async ({ provider }) => ({
        ok: true,
        connection: { provider, credential: 'set' },
      }),
      disconnectProvider: async ({ provider }) => ({
        ok: true,
        connection: { provider, credential: 'missing' },
      }),
    });
    const { client } = await pairClient(server, pairing.issue().code, 'Providers');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'providers-list',
      at: Date.now(),
      type: 'providers.list',
    });
    const listed = await client.next();
    expect(listed['type']).toBe('providers.ok');
    expect((listed['providers'] as Array<{ id: string }>)[0]?.id).toBe('opencode');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'provider-test',
      at: Date.now(),
      type: 'provider.test',
      provider: 'opencode',
      apiKey: key,
    });
    const tested = await client.next();
    expect(tested['type']).toBe('provider.tested');
    expect(tested['code']).toBe('ok');
    expect(JSON.stringify(tested)).not.toContain(key);

    client.send({
      v: PROTOCOL_VERSION,
      id: 'provider-connect',
      at: Date.now(),
      type: 'provider.connect',
      provider: 'opencode',
      apiKey: key,
    });
    const connected = await client.next();
    expect(connected['type']).toBe('provider.connected');
    expect(connected['credential']).toBe('set');
    expect(JSON.stringify(connected)).not.toContain(key);

    client.send({
      v: PROTOCOL_VERSION,
      id: 'provider-disconnect',
      at: Date.now(),
      type: 'provider.disconnect',
      provider: 'opencode',
    });
    const disconnected = await client.next();
    expect(disconnected['type']).toBe('provider.disconnected');
    expect(disconnected['credential']).toBe('missing');

    client.close();
    await server.close();
  });

  it('traduce el rechazo del host a un error de contrato', async () => {
    const { server, pairing } = await hostWith({
      connectProvider: async () => ({
        ok: false,
        code: 'bad-request',
        message: 'This provider signs in on the desktop.',
      }),
    });
    const { client } = await pairClient(server, pairing.issue().code, 'Providers');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'provider-denied',
      at: Date.now(),
      type: 'provider.connect',
      provider: 'native',
      apiKey: 'sk-x',
    });
    const response = await client.next();
    expect(response['type']).toBe('error');
    expect(response['code']).toBe('bad-request');

    client.close();
    await server.close();
  });
});

describe('notificaciones push sobre el WebSocket', () => {
  it('entrega la clave, registra y borra la suscripción', async () => {
    const subscribed: string[] = [];
    const unsubscribed: string[] = [];
    const { server, pairing } = await hostWith({
      pushPublicKey: () => 'BEl-test-key',
      subscribePush: (_deviceId, subscription) => subscribed.push(subscription.endpoint),
      unsubscribePush: (deviceId) => unsubscribed.push(deviceId),
    });
    const { client } = await pairClient(server, pairing.issue().code, 'Push');

    client.send({ v: PROTOCOL_VERSION, id: 'push-key', at: Date.now(), type: 'push.key' });
    const key = await client.next();
    expect(key['type']).toBe('push.key.ok');
    expect(key['publicKey']).toBe('BEl-test-key');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'push-subscribe',
      at: Date.now(),
      type: 'push.subscribe',
      subscription: {
        endpoint: 'https://push.example/a',
        keys: { p256dh: 'p256dh', auth: 'auth' },
      },
    });
    const subscribedFrame = await client.next();
    expect(subscribedFrame['type']).toBe('push.subscribed');
    expect(subscribed).toEqual(['https://push.example/a']);

    client.send({
      v: PROTOCOL_VERSION,
      id: 'push-unsubscribe',
      at: Date.now(),
      type: 'push.unsubscribe',
    });
    const unsubscribedFrame = await client.next();
    expect(unsubscribedFrame['type']).toBe('push.unsubscribed');
    expect(unsubscribed).toHaveLength(1);

    client.close();
    await server.close();
  });

  it('borra la suscripción al revocar el dispositivo', async () => {
    const removed: string[] = [];
    const { server, pairing } = await hostWith({
      removePushForDevice: (deviceId) => removed.push(deviceId),
    });
    const { client, paired } = await pairClient(server, pairing.issue().code, 'Push');
    const device = paired['device'] as { id?: string } | undefined;
    expect(typeof device?.id).toBe('string');

    client.send({
      v: PROTOCOL_VERSION,
      id: 'revoke',
      at: Date.now(),
      type: 'devices.revoke',
      deviceId: device?.id ?? '',
    });
    const reply = await client.next();
    expect(reply['type']).toBe('devices.revoked');
    expect(removed).toEqual([device?.id]);

    client.close();
    await server.close();
  });
});

describe('listado de sesiones sobre el WebSocket', () => {
  it('entrega las sesiones a un dispositivo emparejado', async () => {
    const persistence = new MemoryPersistence();
    const registry = new DeviceRegistry({ persistence });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      listSessions: () =>
        Promise.resolve([
          {
            id: 'session-uno',
            title: 'Primera',
            updatedAt: 1_700_000_000_000,
            seq: 12,
            agentAvailable: true,
            running: false,
            pendingQuestions: 0,
          },
        ]),
    });

    try {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}${WEBSOCKET_PATH}`);
      const messages: Record<string, unknown>[] = [];
      socket.on('message', (data: Buffer) => {
        const parsed = parseServerMessage(data.toString('utf8'));
        if (parsed) messages.push(parsed as Record<string, unknown>);
      });
      await once(socket, 'open');

      socket.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          id: 'h',
          at: Date.now(),
          type: 'hello',
          proto: 1,
          deviceToken: token,
        }),
      );
      socket.send(
        JSON.stringify({ v: PROTOCOL_VERSION, id: 'l', at: Date.now(), type: 'sessions.list' }),
      );

      await new Promise((resolve) => setTimeout(resolve, 300));
      socket.close();

      const listing = messages.find((message) => message['type'] === 'sessions.ok');
      expect(listing).toBeDefined();
      const sessions = listing?.['sessions'] as Array<Record<string, unknown>>;
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ id: 'session-uno', title: 'Primera', state: 'idle' });
    } finally {
      await server.close();
    }
  });

  it('devuelve una lista vacía si el host no tiene fuente de sesiones', async () => {
    const persistence = new MemoryPersistence();
    const registry = new DeviceRegistry({ persistence });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
    });

    try {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}${WEBSOCKET_PATH}`);
      const messages: Record<string, unknown>[] = [];
      socket.on('message', (data: Buffer) => {
        const parsed = parseServerMessage(data.toString('utf8'));
        if (parsed) messages.push(parsed as Record<string, unknown>);
      });
      await once(socket, 'open');
      socket.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          id: 'h',
          at: Date.now(),
          type: 'hello',
          proto: 1,
          deviceToken: token,
        }),
      );
      socket.send(
        JSON.stringify({ v: PROTOCOL_VERSION, id: 'l', at: Date.now(), type: 'sessions.list' }),
      );

      await new Promise((resolve) => setTimeout(resolve, 300));
      socket.close();

      const listing = messages.find((message) => message['type'] === 'sessions.ok');
      expect(listing?.['sessions']).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe('preguntas sobre el WebSocket', () => {
  const batch = {
    callId: 'call-1',
    sessionId: 'session-uno',
    state: 'open' as const,
    createdAt: 0,
    items: [
      {
        id: 'q1',
        text: '¿Sigo?',
        options: [{ label: 'Sí' }, { label: 'No' }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
  };

  async function withServer(
    deps: { answer?: (input: { callId: string; sessionId: string; answers: unknown[] }) => never },
    run: (client: TestClient) => Promise<void>,
  ): Promise<void> {
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      listSessions: () =>
        Promise.resolve([
          {
            id: 'session-uno',
            title: 'Con pregunta',
            updatedAt: 1,
            seq: 3,
            agentAvailable: true,
            running: false,
            pendingQuestions: 1,
          },
        ]),
      listQuestions: () => [batch],
      ...(deps.answer
        ? {
            answerQuestion: deps.answer as unknown as (input: {
              callId: string;
              sessionId: string;
              answers: Array<{ id: string; selected: string[] }>;
            }) => {
              ok: boolean;
              code?: 'not-found' | 'bad-request' | 'internal';
              message?: string;
            },
          }
        : {}),
    });

    try {
      const client = await openClient(server.port);
      client.send(hello({ deviceToken: token }));
      const ready = await client.next();
      expect(ready['type']).toBe('hello.ok');
      await run(client);
      client.close();
    } finally {
      await server.close();
    }
  }

  it('empuja los lotes pendientes justo detrás de la lista', async () => {
    await withServer({}, async (client) => {
      client.send({ v: PROTOCOL_VERSION, id: 'l', at: Date.now(), type: 'sessions.list' });
      const listing = await client.next();
      expect(listing['type']).toBe('sessions.ok');

      const pending = await client.next();
      expect(pending['type']).toBe('question.pending');
      const question = pending['question'] as { callId: string; items: unknown[] };
      expect(question.callId).toBe('call-1');
      expect(question.items).toHaveLength(1);
    });
  });

  it('confirma la respuesta con answer.ok', async () => {
    await withServer({ answer: () => ({ ok: true }) as never }, async (client) => {
      client.send({
        v: PROTOCOL_VERSION,
        id: 'a',
        at: Date.now(),
        type: 'question.answer',
        callId: 'call-1',
        sessionId: 'session-uno',
        answers: [{ id: 'q1', selected: ['Sí'] }],
      });
      const response = await client.next();
      expect(response['type']).toBe('answer.ok');
      expect(response['callId']).toBe('call-1');
    });
  });

  it('traduce el fallo del host a un error de contrato', async () => {
    await withServer(
      {
        answer: () =>
          ({
            ok: false,
            code: 'not-found',
            message: 'La sesión no está cargada en el host.',
          }) as never,
      },
      async (client) => {
        client.send({
          v: PROTOCOL_VERSION,
          id: 'a',
          at: Date.now(),
          type: 'question.answer',
          callId: 'call-1',
          sessionId: 'session-uno',
          answers: [{ id: 'q1', selected: ['Sí'] }],
        });
        const response = await client.next();
        expect(response['type']).toBe('error');
        expect(response['code']).toBe('not-found');
      },
    );
  });
});

describe('transcripción sobre el WebSocket', () => {
  async function withTranscript(
    deps: {
      history?: (
        sessionId: string,
        options: { before?: number; limit?: number },
      ) => Promise<{
        entries: Array<{ seq: number; at: number; event: { kind: 'state'; state: 'idle' } }>;
        hasMore: boolean;
      }>;
      subscribe?: (
        sessionId: string,
        options: { since?: number; onEvent: (e: never) => void; onEnd?: () => void },
      ) => { stop(): void };
      cancel?: (sessionId: string) => boolean;
    },
    run: (client: TestClient) => Promise<void>,
  ): Promise<void> {
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      ...(deps.history ? { readHistory: deps.history } : {}),
      ...(deps.subscribe
        ? {
            subscribeSession: deps.subscribe as unknown as NonNullable<
              Parameters<typeof startCompanionServer>[0]['subscribeSession']
            >,
          }
        : {}),
      ...(deps.cancel ? { cancelRun: deps.cancel } : {}),
    });

    try {
      const client = await openClient(server.port);
      client.send(hello({ deviceToken: token }));
      await client.next();
      await run(client);
      client.close();
    } finally {
      await server.close();
    }
  }

  const entry = {
    seq: 7,
    at: 1_700_000_000_000,
    event: { kind: 'state' as const, state: 'idle' as const },
  };

  it('devuelve una página de historial', async () => {
    await withTranscript(
      { history: async () => ({ entries: [entry], hasMore: true }) },
      async (client) => {
        client.send({
          v: PROTOCOL_VERSION,
          id: 'h',
          at: Date.now(),
          type: 'session.history',
          sessionId: 'session-uno',
          limit: 10,
        });
        const response = await client.next();
        expect(response['type']).toBe('history.ok');
        expect((response['entries'] as unknown[]).length).toBe(1);
        expect(response['hasMore']).toBe(true);
      },
    );
  });

  it('devuelve historial vacío si el host no puede leerlo', async () => {
    await withTranscript({}, async (client) => {
      client.send({
        v: PROTOCOL_VERSION,
        id: 'h',
        at: Date.now(),
        type: 'session.history',
        sessionId: 'session-uno',
      });
      const response = await client.next();
      expect(response['type']).toBe('history.ok');
      expect(response['entries']).toEqual([]);
    });
  });

  it('confirma la suscripción y empuja los eventos', async () => {
    await withTranscript(
      {
        subscribe: (_sessionId, options) => {
          setTimeout(() => options.onEvent(entry as never), 20);
          return { stop: () => undefined };
        },
      },
      async (client) => {
        client.send({
          v: PROTOCOL_VERSION,
          id: 'sub',
          at: Date.now(),
          type: 'session.subscribe',
          sessionId: 'session-uno',
          since: 3,
        });

        const ack = await client.next();
        expect(ack['type']).toBe('session.ok');
        expect(ack['seq']).toBe(3);

        const event = await client.next();
        expect(event['type']).toBe('session.event');
        expect(event['seq']).toBe(7);
      },
    );
  });

  it('cancela una ejecución en curso', async () => {
    await withTranscript({ cancel: () => true }, async (client) => {
      client.send({
        v: PROTOCOL_VERSION,
        id: 'c',
        at: Date.now(),
        type: 'run.cancel',
        sessionId: 'session-uno',
      });
      const response = await client.next();
      expect(response['type']).toBe('run.ok');
      expect(response['state']).toBe('idle');
    });
  });

  it('explica cuando no hay nada que cancelar', async () => {
    await withTranscript({ cancel: () => false }, async (client) => {
      client.send({
        v: PROTOCOL_VERSION,
        id: 'c',
        at: Date.now(),
        type: 'run.cancel',
        sessionId: 'session-uno',
      });
      const response = await client.next();
      expect(response['type']).toBe('error');
      expect(response['code']).toBe('not-found');
    });
  });

  it('confirma el texto enviado a la sesión', async () => {
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');
    const sent: Array<{ sessionId: string; text: string }> = [];

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      sendReply: (sessionId, text) => {
        sent.push({ sessionId, text });
        return Promise.resolve({ ok: true });
      },
    });

    try {
      const client = await openClient(server.port);
      client.send(hello({ deviceToken: token }));
      await client.next();
      client.send({
        v: PROTOCOL_VERSION,
        id: 'r',
        at: Date.now(),
        type: 'reply.send',
        sessionId: 'session-uno',
        text: 'hola desde el móvil',
      });

      const response = await client.next();
      expect(response['type']).toBe('reply.ok');
      expect(response['sessionId']).toBe('session-uno');
      expect(sent).toEqual([{ sessionId: 'session-uno', text: 'hola desde el móvil' }]);
      client.close();
    } finally {
      await server.close();
    }
  });

  it('traduce el fallo al escribir en un error de contrato', async () => {
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      sendReply: () =>
        Promise.resolve({ ok: false, code: 'bad-request' as const, message: 'vacío' }),
    });

    try {
      const client = await openClient(server.port);
      client.send(hello({ deviceToken: token }));
      await client.next();
      client.send({
        v: PROTOCOL_VERSION,
        id: 'r',
        at: Date.now(),
        type: 'reply.send',
        sessionId: 'session-uno',
        text: 'algo',
      });
      const response = await client.next();
      expect(response['type']).toBe('error');
      expect(response['code']).toBe('bad-request');
      client.close();
    } finally {
      await server.close();
    }
  });
});

describe('emparejamiento de punta a punta', () => {
  it('canjea el código, entrega el token y autentica con él', async () => {
    const client = await openClient();
    client.send(hello());
    await client.next();

    client.send({
      v: PROTOCOL_VERSION,
      id: 'redeem',
      at: Date.now(),
      type: 'pair.redeem',
      code,
      deviceName: 'Pixel de prueba',
      platform: 'android',
    });

    const paired = await client.next();
    expect(paired['type']).toBe('pair.ok');
    const token = paired['deviceToken'] as string;
    expect(token).toBeTruthy();
    expect((paired['device'] as { name: string }).name).toBe('Pixel de prueba');
    client.close();

    const second = await openClient();
    second.send(hello({ deviceToken: token }));
    const response = await second.next();
    expect(response['type']).toBe('hello.ok');
    expect((response['device'] as { name: string }).name).toBe('Pixel de prueba');
    second.close();
  });

  it('no permite reutilizar el código', async () => {
    const client = await openClient();
    client.send(hello());
    await client.next();
    client.send({
      v: PROTOCOL_VERSION,
      id: 'again',
      at: Date.now(),
      type: 'pair.redeem',
      code,
      deviceName: 'Otro',
      platform: 'ios',
    });
    const response = await client.next();
    expect(response['code']).toBe('auth-invalid');
    client.close();
  });

  it('rechaza un código inventado', async () => {
    const client = await openClient();
    client.send(hello());
    await client.next();
    client.send({
      v: PROTOCOL_VERSION,
      id: 'bad',
      at: Date.now(),
      type: 'pair.redeem',
      code: 'NOEXISTE',
      deviceName: 'X',
      platform: 'ios',
    });
    const response = await client.next();
    expect(response['code']).toBe('auth-invalid');
    client.close();
  });
});

describe('folders over the WebSocket', () => {
  async function withFolders(
    folders: unknown[],
    run: (client: TestClient) => Promise<void>,
  ): Promise<void> {
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      listSessions: () => Promise.resolve([]),
      listWorkspaces: () => Promise.resolve(folders as never),
    });

    try {
      const client = await openClient(server.port);
      client.send(hello({ deviceToken: token }));
      const ready = await client.next();
      expect(ready['type']).toBe('hello.ok');
      await run(client);
      client.close();
    } finally {
      await server.close();
    }
  }

  it('answers with the folders the host provides', async () => {
    await withFolders(
      [{ id: 'ws-1', title: 'dsh-mobile', directory: 'C:/work', sessionIds: ['s1'] }],
      async (client) => {
        client.send({
          v: PROTOCOL_VERSION,
          id: 'wl',
          at: Date.now(),
          type: 'workspace.list',
        } as never);
        const response = await client.next();
        expect(response['type']).toBe('workspace.ok');
        const workspaces = response['workspaces'] as Array<{ id: string }>;
        expect(workspaces.map((workspace) => workspace.id)).toEqual(['ws-1']);
      },
    );
  });

  it('answers with an empty list when the host has no folders', async () => {
    await withFolders([], async (client) => {
      client.send({
        v: PROTOCOL_VERSION,
        id: 'wl',
        at: Date.now(),
        type: 'workspace.list',
      } as never);
      const response = await client.next();
      expect(response['type']).toBe('workspace.ok');
      expect(response['workspaces']).toEqual([]);
    });
  });
  it('resolves capabilities on every hello, not once at startup', async () => {
    let available = false;
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      listSessions: () => Promise.resolve([]),
      capabilities: () => (available ? ['workspace.list'] : []),
    });

    try {
      const first = await openClient(server.port);
      first.send(hello({ deviceToken: token }));
      const before = await first.next();
      expect((before['host'] as { capabilities?: unknown }).capabilities).toEqual([]);
      first.close();

      available = true;

      const second = await openClient(server.port);
      second.send(hello({ deviceToken: token }));
      const after = await second.next();
      expect((after['host'] as { capabilities?: unknown }).capabilities).toEqual([
        'workspace.list',
      ]);
      second.close();
    } finally {
      await server.close();
    }
  });
});

describe('models over the WebSocket', () => {
  interface ModelDeps {
    listModels?: () => Promise<{
      default?: { provider: string; model: string };
      groups: unknown[];
      failures: unknown[];
    }>;
    selectModel?: (request: unknown) => Promise<{
      ok: boolean;
      code?: string;
      message?: string;
      selection?: { provider: string; model: string; reasoningEffort?: string };
    }>;
  }

  async function exchange(
    deps: ModelDeps,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      listSessions: () => Promise.resolve([]),
      ...(deps.listModels ? { listModels: deps.listModels as never } : {}),
      ...(deps.selectModel ? { selectModel: deps.selectModel as never } : {}),
    });

    try {
      const client = await openClient(server.port);
      client.send(hello({ deviceToken: token }));
      expect((await client.next())['type']).toBe('hello.ok');
      client.send({ v: PROTOCOL_VERSION, id: 'x', at: Date.now(), ...payload } as never);
      const response = await client.next();
      client.close();
      return response;
    } finally {
      await server.close();
    }
  }

  const catalog = {
    default: { provider: 'deepseek', model: 'chat' },
    groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] }],
    failures: [],
  };

  it('hands the catalog to a paired device', async () => {
    const response = await exchange({ listModels: async () => catalog }, { type: 'models.list' });
    expect(response).toMatchObject({ type: 'models.ok', catalog });
  });

  it('refuses models.list when the host cannot describe them', async () => {
    const response = await exchange({}, { type: 'models.list' });
    expect(response).toMatchObject({ type: 'error', code: 'bad-request' });
  });

  it('confirms the selection the host normalized', async () => {
    const seen: unknown[] = [];
    const response = await exchange(
      {
        selectModel: async (request) => {
          seen.push(request);
          return { ok: true, selection: { provider: 'deepseek', model: 'chat' } };
        },
      },
      {
        type: 'model.select',
        sessionId: 'session-1',
        provider: 'deepseek',
        model: 'chat',
        reasoningEffort: 'high',
      },
    );

    expect(response).toMatchObject({
      type: 'model.selected',
      selection: { provider: 'deepseek', model: 'chat' },
    });
    expect(seen).toEqual([
      { sessionId: 'session-1', provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
    ]);
  });

  it.each([
    ['unavailable', 'bad-request'],
    ['not-found', 'not-found'],
    ['failed', 'internal'],
    ['no-service', 'bad-request'],
  ])('maps a %s selection fault to %s', async (code, expected) => {
    const response = await exchange(
      { selectModel: async () => ({ ok: false, code, message: code }) },
      { type: 'model.select', sessionId: 'session-1', provider: 'deepseek', model: 'chat' },
    );
    expect(response).toMatchObject({ type: 'error', code: expected });
  });

  it('refuses models.list without a paired device', async () => {
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      listSessions: () => Promise.resolve([]),
      listModels: async () => catalog,
    });

    try {
      const client = await openClient(server.port);
      client.send({ v: PROTOCOL_VERSION, id: 'm0', at: Date.now(), type: 'models.list' } as never);
      const response = await client.next();
      expect(response).toMatchObject({ type: 'error', code: 'auth-required' });
      client.close();
    } finally {
      await server.close();
    }
  });
});
describe('session actions over the WebSocket', () => {
  interface ActionDeps {
    createSession?: () => Promise<{
      ok: boolean;
      code?: string;
      message?: string;
      sessionId?: string;
    }>;
    archiveSession?: () => Promise<{ ok: boolean; code?: string; message?: string }>;
    unarchiveSession?: (request?: unknown) => Promise<{
      ok: boolean;
      code?: string;
      message?: string;
    }>;
  }

  async function acting(
    deps: ActionDeps,
    run: (client: TestClient) => Promise<void>,
  ): Promise<void> {
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      listSessions: () => Promise.resolve([]),
      ...(deps.createSession ? { createSession: deps.createSession as never } : {}),
      ...(deps.archiveSession ? { archiveSession: deps.archiveSession as never } : {}),
      ...(deps.unarchiveSession ? { unarchiveSession: deps.unarchiveSession as never } : {}),
    });

    try {
      const client = await openClient(server.port);
      client.send(hello({ deviceToken: token }));
      expect((await client.next())['type']).toBe('hello.ok');
      await run(client);
      client.close();
    } finally {
      await server.close();
    }
  }

  it('creates a session and answers with its id', async () => {
    await acting(
      { createSession: async () => ({ ok: true, sessionId: 'new-1' }) },
      async (client) => {
        client.send({
          v: PROTOCOL_VERSION,
          id: 'c1',
          at: Date.now(),
          type: 'session.create',
          workspaceId: 'ws-1',
        } as never);
        const response = await client.next();
        expect(response['type']).toBe('session.created');
        expect(response['sessionId']).toBe('new-1');
      },
    );
  });

  it('answers not-found when the folder is gone', async () => {
    await acting(
      { createSession: async () => ({ ok: false, code: 'no-folder', message: 'gone' }) },
      async (client) => {
        client.send({
          v: PROTOCOL_VERSION,
          id: 'c2',
          at: Date.now(),
          type: 'session.create',
          workspaceId: 'gone',
        } as never);
        const response = await client.next();
        expect(response['type']).toBe('error');
        expect(response['code']).toBe('not-found');
      },
    );
  });

  it('archives and confirms', async () => {
    await acting({ archiveSession: async () => ({ ok: true }) }, async (client) => {
      client.send({
        v: PROTOCOL_VERSION,
        id: 'a1',
        at: Date.now(),
        type: 'workspace.archive',
        sessionId: 's1',
      } as never);
      const response = await client.next();
      expect(response['type']).toBe('workspace.archived');
      expect(response['sessionId']).toBe('s1');
    });
  });

  it('refuses to answer when the host has no handler wired', async () => {
    await acting({}, async (client) => {
      client.send({
        v: PROTOCOL_VERSION,
        id: 'a2',
        at: Date.now(),
        type: 'workspace.archive',
        sessionId: 's1',
      } as never);
      const response = await client.next();
      expect(response['type']).toBe('error');
      expect(response['code']).toBe('bad-request');
    });
  });

  it('refuses to create when the host has no handler wired', async () => {
    const response = await exchange({}, { type: 'session.create', workspaceId: 'ws-1' });
    expect(response['type']).toBe('error');
    expect(response['code']).toBe('bad-request');
  });

  it('treats a host without the create controller as a missing capability', async () => {
    const response = await exchange(
      { createSession: async () => ({ ok: false, code: 'no-service', message: 'no service' }) },
      { type: 'session.create', workspaceId: 'ws-1' },
    );
    expect(response['type']).toBe('error');
    expect(response['code']).toBe('bad-request');
  });

  it.each([
    ['active', 'denied'],
    ['failed', 'internal'],
    ['not-found', 'not-found'],
    ['no-service', 'bad-request'],
  ])('maps the archive refusal %s to %s', async (refusal, expected) => {
    const response = await exchange(
      { archiveSession: async () => archiveResult(refusal) },
      { type: 'workspace.archive', sessionId: 's1' },
    );
    expect(response['type']).toBe('error');
    expect(response['code']).toBe(expected);
  });

  it('keeps `denied` for the running turn, so the app can say "stop it first"', async () => {
    const response = await exchange(
      { archiveSession: async () => archiveResult('active') },
      { type: 'workspace.archive', sessionId: 's1' },
    );
    expect(response['code']).toBe('denied');
  });

  function archiveResult(code: string): { ok: boolean; code: string; message: string } {
    return { ok: false, code, message: code };
  }

  it('restores an archived session', async () => {
    const seen: unknown[] = [];
    const response = await exchange(
      {
        unarchiveSession: async (request) => {
          seen.push(request);
          return { ok: true };
        },
      },
      {
        type: 'workspace.unarchive',
        sessionId: 's1',
      },
    );
    expect(response).toMatchObject({ type: 'workspace.unarchived', sessionId: 's1' });
    expect(seen).toEqual([{ sessionId: 's1' }]);
  });

  it.each([
    ['not-found', 'not-found'],
    ['no-service', 'bad-request'],
    ['failed', 'internal'],
  ])('maps a %s restore fault to %s', async (code, expected) => {
    const response = await exchange(
      { unarchiveSession: async () => ({ ok: false, code, message: code }) },
      { type: 'workspace.unarchive', sessionId: 's1' },
    );
    expect(response).toMatchObject({ type: 'error', code: expected });
  });

  it('refuses to restore when the host has no handler wired', async () => {
    const response = await exchange({}, { type: 'workspace.unarchive', sessionId: 's1' });
    expect(response).toMatchObject({ type: 'error', code: 'bad-request' });
  });

  it('passes includeArchived to the session source', async () => {
    const seen: unknown[] = [];
    const registry = new DeviceRegistry({ persistence: new MemoryPersistence() });
    const { token } = registry.enroll('Pixel', 'android');

    const server = await startCompanionServer({
      pairing: new PairingService(),
      devices: registry,
      port: 0,
      listSessions: (options) => {
        seen.push(options);
        return Promise.resolve([]);
      },
    });

    try {
      const client = await openClient(server.port);
      client.send(hello({ deviceToken: token }));
      expect((await client.next())['type']).toBe('hello.ok');

      client.send({
        v: PROTOCOL_VERSION,
        id: 'l1',
        at: Date.now(),
        type: 'sessions.list',
        includeArchived: true,
      } as never);
      expect((await client.next())['type']).toBe('sessions.ok');

      client.send({
        v: PROTOCOL_VERSION,
        id: 'l2',
        at: Date.now(),
        type: 'sessions.list',
      } as never);
      expect((await client.next())['type']).toBe('sessions.ok');
      client.close();
    } finally {
      await server.close();
    }

    expect(seen).toEqual([{ includeArchived: true }, {}]);
  });

  async function exchange(
    deps: ActionDeps,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let received: Record<string, unknown> = {};
    await acting(deps, async (client) => {
      client.send({ v: PROTOCOL_VERSION, id: 'x', at: Date.now(), ...payload } as never);
      received = await client.next();
    });
    return received;
  }
});
