import { test } from 'node:test';
import { PROFILES } from '../bot/config.mjs';
import { surviveBadDays } from './chaos.mjs';

test('cautious: days of lost answers, refusals and crashes break no rule', () => surviveBadDays(PROFILES.cautious, [11, 22]));
