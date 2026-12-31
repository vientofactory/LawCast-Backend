import { createServer, type Server } from 'node:http';
import { CacheModule } from '@nestjs/cache-manager';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { AiSummaryModule } from './ai-summary.module';
import { AiSummaryService } from './ai-summary.service';
import { OllamaClientService } from '../ollama/ollama-client.service';

interface ResponseFixture {
  status: number;
  raw: unknown;
}

describe('AI summary module with real provider HTTP boundaries', () => {
  let server: Server;
  let module: TestingModule;
  let service: AiSummaryService;
  let responses: ResponseFixture[];
  let requests: unknown[];

  beforeEach(async () => {
    responses = [
      { status: 200, raw: '{"passageId":1,"summary":"지원 대상을 확대한다."}' },
    ];
    requests = [];
    server = createServer((request, response) => {
      if (request.url === '/api/tags') {
        response
          .setHeader('content-type', 'application/json')
          .end('{"models":[]}');
        return;
      }
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        requests.push(JSON.parse(body));
        const next = responses.shift() ?? {
          status: 500,
          raw: 'unexpected extra request',
        };
        response
          .writeHead(next.status, { 'content-type': 'application/json' })
          .end(JSON.stringify({ response: next.raw }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    module = await Test.createTestingModule({
      imports: [
        CacheModule.register({ isGlobal: true }),
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              ollama: {
                enabled: true,
                apiUrl: `http://127.0.0.1:${port}`,
                model: 'fixture',
                timeout: 2000,
              },
            }),
          ],
        }),
        AiSummaryModule,
      ],
    }).compile();
    service = module.get(AiSummaryService);
  });
  afterEach(async () => {
    await module?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('wires the domain consumer to the raw client and accepts only a valid source selection', async () => {
    expect(module.get(OllamaClientService).isConfigured()).toBe(true);
    expect(
      await service.summarizeProposal(
        'title',
        '이에 지원 대상을 확대하려는 것임.',
      ),
    ).toBe('지원 대상을 확대한다.');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      model: 'fixture',
      stream: false,
      options: { temperature: 0.2, num_predict: 220 },
    });
    expect((await service.getMetrics()).summary).toMatchObject({
      total: 1,
      success: 1,
      failed: 0,
    });
  });
  it('performs a single bounded rewrite while preserving healthy transport for content rejection', async () => {
    responses = [
      { status: 200, raw: 'untrusted prose' },
      { status: 200, raw: '{"passageId":99}' },
    ];
    expect(
      await service.summarizeProposal(
        'title',
        '이에 지원 대상을 확대하려는 것임.',
      ),
    ).toBeNull();
    expect(requests).toHaveLength(2);
    expect(await service.getMetrics()).toMatchObject({
      health: { status: 'healthy' },
      summary: { total: 1, failed: 1, success: 0 },
    });
  });
  it('does not turn a transport error into a model-content retry', async () => {
    responses = [{ status: 503, raw: 'unavailable' }];
    expect(
      await service.summarizeProposal(
        'title',
        '이에 지원 대상을 확대하려는 것임.',
      ),
    ).toBeNull();
    expect(requests).toHaveLength(1);
    expect(await service.getMetrics()).toMatchObject({
      health: { status: 'unhealthy' },
      summary: { total: 1, failed: 1, success: 0 },
    });
  });
  it('does no provider work for blocked input', async () => {
    expect(
      await service.summarizeProposal(
        'title',
        '현행법은 지원을 규정하고 있음.',
      ),
    ).toBeNull();
    expect(requests).toHaveLength(0);
  });
});
