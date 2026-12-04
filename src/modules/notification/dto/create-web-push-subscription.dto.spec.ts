import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateWebPushSubscriptionDto } from './create-web-push-subscription.dto';

describe('Web push replacement identity validation', () => {
  const payload = {
    endpoint: 'https://push.example/new',
    p256dh: 'new-key',
    auth: 'new-auth',
    proof: 'proof',
  };
  const previousSubscription = {
    endpoint: 'https://push.example/old',
    p256dh: 'old-key',
    auth: 'old-auth',
  };

  it('validates ordinary registrations and a complete replacement identity', async () => {
    expect(
      await validate(plainToInstance(CreateWebPushSubscriptionDto, payload)),
    ).toHaveLength(0);
    expect(
      await validate(
        plainToInstance(CreateWebPushSubscriptionDto, {
          ...payload,
          previousSubscription,
        }),
      ),
    ).toHaveLength(0);
  });

  it.each([
    null,
    {},
    [],
    [previousSubscription],
    'not-an-object',
    { ...previousSubscription, endpoint: 'http://push.example/old' },
    { ...previousSubscription, auth: '' },
    { ...previousSubscription, p256dh: 'x'.repeat(513) },
  ])(
    'rejects a malformed previous subscription identity %#',
    async (previousSubscription) => {
      expect(
        await validate(
          plainToInstance(CreateWebPushSubscriptionDto, {
            ...payload,
            previousSubscription,
          }),
        ),
      ).not.toHaveLength(0);
    },
  );

  it.each([null, 0, -1, 1.5, '1'])(
    'rejects malformed optional discussion identifiers: %j',
    async (threadId) => {
      expect(
        await validate(
          plainToInstance(CreateWebPushSubscriptionDto, {
            ...payload,
            threadId,
          }),
        ),
      ).not.toHaveLength(0);
    },
  );

  it('accepts a positive optional discussion identifier', async () => {
    expect(
      await validate(
        plainToInstance(CreateWebPushSubscriptionDto, {
          ...payload,
          threadId: 1,
        }),
      ),
    ).toHaveLength(0);
  });
});
