import { VERSION } from 'appfolio-sdk';
import { expectTypeOf } from 'vitest';

expectTypeOf(VERSION).toEqualTypeOf<string>();
