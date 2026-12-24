import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NoticeArchiveService } from './notice-archive.service';
import { normalizeOgContent, renderNoticeOgImage } from './notice-og-renderer';

@Injectable()
export class NoticeOgImageService {
  private readonly inFlight = new Map<string, Promise<Buffer>>();
  private readonly images = new Map<string, Buffer>();
  private imageBytes = 0;
  private static readonly MAX_IN_FLIGHT = 2;
  private static readonly MAX_IMAGES = 32;
  private static readonly MAX_BYTES = 8 * 1024 * 1024;

  constructor(
    private readonly archive: NoticeArchiveService,
    private readonly config: ConfigService,
  ) {}

  getImage(num: number): Promise<Buffer> {
    const enabled = !!this.config.get<boolean>('ollama.enabled');
    const key = `${num}:${enabled}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    if (this.inFlight.size >= NoticeOgImageService.MAX_IN_FLIGHT) {
      throw new ServiceUnavailableException(
        '이미지 생성이 혼잡합니다. 잠시 후 다시 시도해 주세요.',
      );
    }
    const task = this.createImage(num, enabled).finally(() =>
      this.inFlight.delete(key),
    );
    this.inFlight.set(key, task);
    return task;
  }

  private async createImage(num: number, enabled: boolean): Promise<Buffer> {
    // Always read the current archive before the content-keyed cache lookup.
    const { detail } =
      await this.archive.getArchivedNoticeDetailWithRevision(num);
    const content = normalizeOgContent({
      title: detail.notice.subject,
      aiSummary:
        enabled && detail.notice.aiSummaryStatus === 'ready'
          ? detail.notice.aiSummary
          : '',
      committee:
        detail.originalContent.committee ?? detail.notice.committee ?? '',
      noticePeriod: detail.originalContent.noticePeriod ?? '',
      proposer: detail.originalContent.proposer ?? '',
    });
    const key = JSON.stringify(content);
    const cached = this.images.get(key);
    if (cached) {
      this.images.delete(key);
      this.images.set(key, cached);
      return cached;
    }
    const image = await renderNoticeOgImage(content);
    // Different notice requests can converge on the same normalized content.
    const shared = this.images.get(key);
    if (shared) return shared;
    if (image.length <= NoticeOgImageService.MAX_BYTES) {
      while (
        this.images.size >= NoticeOgImageService.MAX_IMAGES ||
        this.imageBytes + image.length > NoticeOgImageService.MAX_BYTES
      ) {
        const oldest = this.images.keys().next().value;
        this.imageBytes -= this.images.get(oldest).length;
        this.images.delete(oldest);
      }
      this.images.set(key, image);
      this.imageBytes += image.length;
    }
    return image;
  }
}
