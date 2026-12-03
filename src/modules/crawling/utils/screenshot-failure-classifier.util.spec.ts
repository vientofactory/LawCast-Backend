import {
  classifyScreenshotError,
  formatScreenshotCaptureError,
  ScreenshotFailureReason,
} from './screenshot-failure-classifier.util';

describe('Screenshot failure classification', () => {
  it.each([
    'MaxListenersExceededWarning',
    'maxListeners exceeded',
    'MAXLISTENERS exceeded',
  ])('normalizes listener-limit errors before matching %s', (message) => {
    expect(classifyScreenshotError(new Error(message))).toBe(
      ScreenshotFailureReason.BROWSER_ERROR,
    );
  });

  it('preserves rate-limit precedence over browser timeouts', () => {
    expect(
      classifyScreenshotError(new Error('Waitingroom navigation timeout')),
    ).toBe(ScreenshotFailureReason.RATE_LIMITED);
  });

  it('preserves network precedence over browser errors', () => {
    expect(
      classifyScreenshotError(new Error('ECONNRESET while browser closed')),
    ).toBe(ScreenshotFailureReason.NETWORK_ERROR);
  });

  it('keeps unknown raw errors and user-facing messages unchanged', () => {
    expect(classifyScreenshotError('fixture')).toBe(
      ScreenshotFailureReason.UNKNOWN,
    );
    expect(
      formatScreenshotCaptureError(ScreenshotFailureReason.UNKNOWN, 'fixture'),
    ).toBe('fixture');
    expect(
      formatScreenshotCaptureError(ScreenshotFailureReason.BROWSER_ERROR),
    ).toBe('브라우저 오류로 스크린샷을 캡처하지 못했습니다 (browser_error)');
  });
});
