import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class RecaptchaService {
  private readonly logger = new Logger(RecaptchaService.name);
  constructor(private readonly config: ConfigService) {}

  async verifyProof(
    proof: string,
    ip: string,
    context: string,
  ): Promise<boolean> {
    const secret = this.config.get<string>('recaptcha.secretKey', '');
    const hosts = this.config.get<string[]>('recaptcha.hostnames', []);
    const minScore = this.config.get<number>('recaptcha.minScore', 0.5);
    const actions = [
      'webhook-registration',
      'webpush-subscription',
      'discussion-thread',
      'discussion-comment',
    ];
    if (
      !secret ||
      !hosts.length ||
      !Number.isFinite(minScore) ||
      minScore < 0 ||
      minScore > 1 ||
      typeof proof !== 'string' ||
      !proof.trim() ||
      proof.length > 4096 ||
      !ip ||
      !actions.includes(context)
    )
      return false;
    try {
      const response = await globalThis.fetch(
        'https://www.google.com/recaptcha/api/siteverify',
        {
          method: 'POST',
          body: new URLSearchParams({ secret, response: proof, remoteip: ip }),
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
        },
      );
      if (!response.ok) return false;
      const result = await response.json();
      const age = Date.now() - Date.parse(result.challenge_ts);
      return (
        result.success === true &&
        typeof result.score === 'number' &&
        Number.isFinite(result.score) &&
        result.score >= minScore &&
        result.score <= 1 &&
        result.action === context.replaceAll('-', '_') &&
        hosts.includes(result.hostname) &&
        Number.isFinite(age) &&
        age >= -10000 &&
        age <= 120000
      );
    } catch {
      this.logger.warn('reCAPTCHA verification unavailable');
      return false;
    }
  }
}
