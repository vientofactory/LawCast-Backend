import { ConfigService } from '@nestjs/config';
import { NoticeArchiveService } from './notice-archive.service';
import { NoticeOgImageService } from './notice-og-image.service';
import * as renderer from './notice-og-renderer';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('NoticeOgImageService admission and content cache', () => {
  let enabled: boolean;
  let subject: string;
  let summary: string;
  let render: jest.SpyInstance;
  let read: jest.Mock;
  let service: NoticeOgImageService;
  beforeEach(() => {
    enabled = true;
    subject = '개인정보 보호법';
    summary = '정보주체의 권리를 보호합니다.';
    read = jest.fn(async () => ({
      detail: {
        notice: { subject, aiSummaryStatus: 'ready', aiSummary: summary },
        originalContent: {
          committee: '정무위원회',
          noticePeriod: '2026-12-01 ~ 2026-12-15',
          proposer: '홍길동의원 등 10인',
        },
      },
    }));
    render = jest
      .spyOn(renderer, 'renderNoticeOgImage')
      .mockResolvedValue(Buffer.from('png'));
    service = new NoticeOgImageService(
      {
        getArchivedNoticeDetailWithRevision: read,
      } as unknown as NoticeArchiveService,
      { get: () => enabled } as unknown as ConfigService,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it('coalesces same-notice bursts before archive reads and native work', async () => {
    const gate = deferred<Buffer>();
    render.mockReturnValue(gate.promise);
    const requests = Array.from({ length: 40 }, () => service.getImage(1));
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    gate.resolve(Buffer.from('png'));
    await expect(Promise.all(requests)).resolves.toHaveLength(40);
  });
  it('admits at most two distinct generations and releases slots on success', async () => {
    const gate = deferred<Buffer>();
    render.mockReturnValue(gate.promise);
    const first = service.getImage(1),
      second = service.getImage(2);
    expect(() => service.getImage(3)).toThrow('이미지 생성이 혼잡합니다.');
    gate.resolve(Buffer.from('png'));
    await Promise.all([first, second]);
    await expect(service.getImage(3)).resolves.toEqual(Buffer.from('png'));
  });
  it('releases rejected work and does not cache the failure', async () => {
    render.mockRejectedValueOnce(new Error('native failure'));
    await expect(service.getImage(1)).rejects.toThrow('native failure');
    await expect(service.getImage(1)).resolves.toEqual(Buffer.from('png'));
    expect(render).toHaveBeenCalledTimes(2);
  });
  it('releases archive failures before retry', async () => {
    read.mockRejectedValueOnce(new Error('missing archive'));
    await expect(service.getImage(1)).rejects.toThrow('missing archive');
    await expect(service.getImage(1)).resolves.toEqual(Buffer.from('png'));
  });
  it('rechecks current content and invalidates title and summary changes', async () => {
    await service.getImage(1);
    await service.getImage(1);
    expect(render).toHaveBeenCalledTimes(1);
    subject = '수정 법률안';
    await service.getImage(1);
    summary = '수정 요약';
    await service.getImage(1);
    expect(read).toHaveBeenCalledTimes(4);
    expect(render).toHaveBeenCalledTimes(3);
  });
  it('separates summary visibility even while an enabled render is pending', async () => {
    const gate = deferred<Buffer>();
    render.mockReturnValueOnce(gate.promise);
    const visible = service.getImage(1);
    await Promise.resolve();
    enabled = false;
    await service.getImage(1);
    expect(render.mock.calls[1][0].aiSummary).toBe('');
    gate.resolve(Buffer.from('visible'));
    await visible;
    await service.getImage(1);
    expect(render.mock.calls.at(-1)[0].aiSummary).toBe('');
  });
  it('omits summaries until their ready status is published', async () => {
    const result = await read();
    result.detail.notice.aiSummaryStatus = 'pending';
    read.mockResolvedValueOnce(result);
    await service.getImage(1);
    expect(render.mock.calls[0][0].aiSummary).toBe('');
  });
  it.each(['committee', 'noticePeriod', 'proposer'] as const)(
    'invalidates changed visible field %s',
    async (field) => {
      await service.getImage(1);
      const result = await read();
      result.detail.originalContent[field] = '수정된 값';
      read.mockResolvedValueOnce(result);
      await service.getImage(1);
      expect(render).toHaveBeenCalledTimes(2);
    },
  );
  it('bounds the number of small cached images independently of byte capacity', async () => {
    for (let i = 0; i < 40; i++) {
      subject = `법률안 ${i}`;
      await service.getImage(i + 1);
    }
    expect(Reflect.get(service, 'images').size).toBe(32);
  });
  it('does not double-count identical content rendered by different notices concurrently', async () => {
    render.mockImplementation(async () => Buffer.alloc(1024 * 1024));
    await Promise.all([service.getImage(1), service.getImage(2)]);
    expect(Reflect.get(service, 'imageBytes')).toBe(1024 * 1024);
    expect(Reflect.get(service, 'images').size).toBe(1);
  });
  it('bounds cached bytes and evicts least recently used content', async () => {
    render.mockImplementation(async () => Buffer.alloc(1024 * 1024));
    for (let i = 0; i < 12; i++) {
      subject = `법률안 ${i}`;
      await service.getImage(i + 1);
    }
    expect(Reflect.get(service, 'imageBytes')).toBeLessThanOrEqual(
      8 * 1024 * 1024,
    );
    expect(Reflect.get(service, 'images').size).toBe(8);
    subject = '법률안 0';
    await service.getImage(1);
    expect(render).toHaveBeenCalledTimes(13);
  });
  it('does not retain a single image over the byte budget', async () => {
    render.mockResolvedValue(Buffer.alloc(8 * 1024 * 1024 + 1));
    await service.getImage(1);
    await service.getImage(1);
    expect(Reflect.get(service, 'imageBytes')).toBe(0);
    expect(render).toHaveBeenCalledTimes(2);
  });
});
