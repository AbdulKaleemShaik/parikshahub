import { createDb } from '../../common/db';
import { makeOutbox } from '../../common/outbox';
import * as schema from './schema';

export const { db } = createDb('evaluation', schema, 15);
export const box = makeOutbox(schema.outbox);

export const OMR_QUEUE = 'eval-omr';
export const SCORING_QUEUE = 'eval-scoring';
export const RESULTS_QUEUE = 'eval-results';
export const SCORING_CHUNK = 1000;
