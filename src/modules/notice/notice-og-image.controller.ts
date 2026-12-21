import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Req,
  Res,
  StreamableFile,
  ServiceUnavailableException,
  UseFilters,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { ApiReadRateLimitService } from '../shared/api-read-rate-limit.service';
import { ApiReadRateLimitFilter } from '../shared/api-read-rate-limit.filter';
import { NoticeOgImageService } from './notice-og-image.service';

@ApiTags('LawCast')
@Controller('api/notices')
@UseFilters(ApiReadRateLimitFilter)
export class NoticeOgImageController {
  constructor(
    private readonly images: NoticeOgImageService,
    private readonly rateLimit: ApiReadRateLimitService,
  ) {}

  @Get(':num/og.png')
  async getImage(
    @Param('num') raw: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const num = Number(raw);
    if (
      raw.length > 16 ||
      !/^[1-9]\d*$/.test(raw) ||
      !Number.isSafeInteger(num)
    )
      throw new BadRequestException('유효하지 않은 법률안 번호입니다.');
    await this.rateLimit.assertAllowed(request, 'expensive');
    let image: Buffer;
    try {
      image = await this.images.getImage(num);
    } catch (error) {
      if (error instanceof ServiceUnavailableException)
        response.setHeader('Retry-After', '1');
      throw error;
    }
    response.setHeader('Content-Type', 'image/png');
    response.setHeader('Cache-Control', 'public, max-age=300');
    return new StreamableFile(image);
  }
}
