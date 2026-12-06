import { HttpException, HttpStatus, BadRequestException } from '@nestjs/common';
import { ApiResponseUtils, ErrorContext } from '../utils/api-response.utils';

describe('ApiResponseUtils', () => {
  let originalNodeEnv: NodeJS.ProcessEnv['NODE_ENV'];

  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  describe('success', () => {
    it('should create success response without data and message', () => {
      const result = ApiResponseUtils.success();

      expect(result).toEqual({
        success: true,
      });
    });

    it('should create success response with data only', () => {
      const data = { id: 1, name: 'test' };
      const result = ApiResponseUtils.success(data);

      expect(result).toEqual({
        success: true,
        data,
      });
    });

    it('should create success response with data and message', () => {
      const data = { id: 1, name: 'test' };
      const message = 'Operation successful';
      const result = ApiResponseUtils.success(data, message);

      expect(result).toEqual({
        success: true,
        message,
        data,
      });
    });

    it('should handle undefined data', () => {
      const result = ApiResponseUtils.success(undefined, 'Success');

      expect(result).toEqual({
        success: true,
        message: 'Success',
      });
    });
  });

  describe('webhookSuccess', () => {
    it('should create response for successful webhook test result', () => {
      const testResult = { success: true, error: null };
      const result = ApiResponseUtils.webhookSuccess(testResult);

      expect(result).toEqual({
        success: true,
        message: '웹훅이 등록되고 테스트되었습니다',
        data: {
          success: true,
          message: '웹훅이 등록되고 테스트되었습니다',
          testResult: {
            success: true,
            error: null,
          },
        },
        testResult: {
          success: true,
          error: null,
        },
      });
    });

    it('should create response for failed webhook test result', () => {
      const testResult = {
        success: false,
        error: new Error('Connection failed'),
      };
      const result = ApiResponseUtils.webhookSuccess(testResult);

      expect(result).toEqual({
        success: true,
        message: '웹훅은 등록되었지만 테스트에 실패했습니다 (일시적 오류)',
        data: {
          success: true,
          message: '웹훅은 등록되었지만 테스트에 실패했습니다 (일시적 오류)',
          testResult: {
            success: false,
            error: 'Connection failed',
          },
        },
        testResult: {
          success: false,
          error: 'Connection failed',
        },
      });
    });

    it('should handle failed test result without error', () => {
      const testResult = { success: false };
      const result = ApiResponseUtils.webhookSuccess(testResult);

      expect(result).toEqual({
        success: true,
        message: '웹훅은 등록되었지만 테스트에 실패했습니다 (일시적 오류)',
        data: {
          success: true,
          message: '웹훅은 등록되었지만 테스트에 실패했습니다 (일시적 오류)',
          testResult: {
            success: false,
            error: null,
          },
        },
        testResult: {
          success: false,
          error: null,
        },
      });
    });
  });

  describe('error', () => {
    it('should create error response with message only', () => {
      const message = 'Something went wrong';
      const result = ApiResponseUtils.error(message);

      expect(result).toEqual({
        success: false,
        message,
      });
    });

    it('should create error response with message and details', () => {
      const message = 'Something went wrong';
      const details = 'Detailed error information';
      const result = ApiResponseUtils.error(message, details);

      expect(result).toEqual({
        success: false,
        message,
        details,
      });
    });
  });

  describe('handleError', () => {
    it('should rethrow BadRequestException', () => {
      const exception = new BadRequestException('Bad request');

      expect(() => {
        ApiResponseUtils.handleError(exception, ErrorContext.DEFAULT);
      }).toThrow(BadRequestException);
    });

    it('should rethrow HttpException', () => {
      const exception = new HttpException(
        'Server error',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );

      expect(() => {
        ApiResponseUtils.handleError(exception, ErrorContext.DEFAULT);
      }).toThrow(HttpException);
    });

    it('should wrap unknown Error as HttpException', () => {
      const error = new Error('Unknown error');

      expect(() => {
        ApiResponseUtils.handleError(error, ErrorContext.DEFAULT);
      }).toThrow(HttpException);

      try {
        ApiResponseUtils.handleError(error, ErrorContext.DEFAULT);
      } catch (e) {
        expect(e).toBeInstanceOf(HttpException);
        expect((e as HttpException).getStatus()).toBe(
          HttpStatus.INTERNAL_SERVER_ERROR,
        );
        expect((e as HttpException).getResponse()).toMatchObject({
          success: false,
          message: '작업 중 오류가 발생했습니다.',
          error: 'Unknown error',
        });
      }
    });

    it('should wrap unknown object as HttpException', () => {
      const error = { unknown: 'error' };

      try {
        ApiResponseUtils.handleError(error, ErrorContext.DEFAULT);
      } catch (e) {
        expect(e).toBeInstanceOf(HttpException);
        expect((e as HttpException).getResponse()).toMatchObject({
          success: false,
          message: '작업 중 오류가 발생했습니다.',
          error: '알 수 없는 오류',
        });
      }
    });

    it('should use default context', () => {
      const error = new Error('Test error');

      try {
        ApiResponseUtils.handleError(error);
      } catch (e) {
        expect((e as HttpException).getResponse()).toMatchObject({
          message: '작업 중 오류가 발생했습니다.',
        });
      }
    });

    it('should use enum context correctly', () => {
      const error = new Error('Test error');

      try {
        ApiResponseUtils.handleError(error, ErrorContext.WEBHOOK_REGISTRATION);
      } catch (e) {
        expect((e as HttpException).getResponse()).toMatchObject({
          message: '웹훅 등록 중 오류가 발생했습니다.',
        });
      }
    });

    it('should hide internal error message in production', () => {
      process.env.NODE_ENV = 'production';

      try {
        ApiResponseUtils.handleError(
          new Error('Sensitive internal message'),
          ErrorContext.DEFAULT,
        );
      } catch (e) {
        expect((e as HttpException).getResponse()).toMatchObject({
          message: '작업 중 오류가 발생했습니다.',
          error: '내부 서버 오류',
        });
      }
    });
  });

  describe('createVerificationFailedException', () => {
    it('should create verification failure exception', () => {
      const exception = ApiResponseUtils.createVerificationFailedException();

      expect(exception).toBeInstanceOf(BadRequestException);
      expect(exception.getResponse()).toEqual({
        success: false,
        message: '보안 검증에 실패했습니다. 잠시 후 다시 시도해 주세요.',
      });
    });
  });

  describe('createWebhookTestFailedException', () => {
    it('should create webhook test failure exception without error message', () => {
      const exception = ApiResponseUtils.createWebhookTestFailedException();

      expect(exception).toBeInstanceOf(BadRequestException);
      expect(exception.getResponse()).toEqual({
        success: false,
        message: '웹훅 테스트에 실패했습니다.',
        details: undefined,
      });
    });

    it('should create webhook test failure exception with error message', () => {
      const errorMessage = 'Connection timeout';
      const exception =
        ApiResponseUtils.createWebhookTestFailedException(errorMessage);

      expect(exception).toBeInstanceOf(BadRequestException);
      expect(exception.getResponse()).toEqual({
        success: false,
        message: '웹훅 테스트에 실패했습니다.',
        details: errorMessage,
      });
    });

    it('should create specific error messages for different error types', () => {
      const testCases = [
        {
          errorType: 'INVALID_WEBHOOK',
          expectedMessage: '유효하지 않은 Discord 웹훅 URL입니다.',
        },
        {
          errorType: 'NOT_FOUND',
          expectedMessage:
            '웹훅을 찾을 수 없습니다. 삭제되었거나 잘못된 URL입니다.',
        },
        {
          errorType: 'UNAUTHORIZED',
          expectedMessage: '웹훅에 대한 권한이 없습니다.',
        },
        {
          errorType: 'FORBIDDEN',
          expectedMessage: '웹훅 사용이 차단되었습니다.',
        },
        {
          errorType: 'RATE_LIMITED',
          expectedMessage: '요청이 제한되었습니다. 잠시 후 다시 시도해 주세요.',
        },
        {
          errorType: 'NETWORK_ERROR',
          expectedMessage:
            '네트워크 오류가 발생했습니다. 연결을 확인해 주세요.',
        },
      ];

      for (const testCase of testCases) {
        const exception = ApiResponseUtils.createWebhookTestFailedException(
          'Test error',
          testCase.errorType,
        );

        expect(exception.getResponse()).toMatchObject({
          success: false,
          message: testCase.expectedMessage,
          details: 'Test error',
        });
      }
    });

    it('should hide details field in production', () => {
      process.env.NODE_ENV = 'production';

      const exception = ApiResponseUtils.createWebhookTestFailedException(
        'Sensitive backend details',
        'INVALID_WEBHOOK',
      );

      expect(exception.getResponse()).toMatchObject({
        success: false,
        message: '유효하지 않은 Discord 웹훅 URL입니다.',
        details: undefined,
      });
    });
  });
});
