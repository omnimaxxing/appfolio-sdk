import 'server-only';
import { AppFolio } from 'appfolio-sdk';
import { createMockAppFolio } from 'appfolio-sdk/testing';

/** Mock AppFolio unless real credentials are configured (or APPFOLIO_MOCK=1 forces it). */
export const usingMock = process.env.APPFOLIO_MOCK === '1' || !process.env.APPFOLIO_CLIENT_ID;

const mock = usingMock ? createMockAppFolio({ seed: 42, records: { vendors: 60 } }) : undefined;

export const appfolio = mock
  ? new AppFolio({
      clientId: 'mock',
      clientSecret: 'mock',
      developerId: 'mock',
      databaseId: 'mock-production',
      fetch: mock.fetch,
    })
  : new AppFolio();

/** Writes go to the practice database only. Undefined when none is configured. */
export const practice = mock
  ? appfolio.withDatabase('mock-practice')
  : process.env.APPFOLIO_PRACTICE_DATABASE_ID
    ? appfolio.withDatabase(process.env.APPFOLIO_PRACTICE_DATABASE_ID)
    : undefined;

/** Exposed so the demo can sign a test webhook; real apps never have this. */
export const mockAppFolio = mock;
