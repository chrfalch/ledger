import buildsDdpath from './builds-ddpath/case.js';
import type { EvalCase } from './lib.js';
import plainSummary from './plain-summary/case.js';
import prLink from './pr-link/case.js';
import reviewGate from './review-gate/case.js';
import routingVolume from './routing-volume/case.js';
import statusMarks from './status-marks/case.js';
import testFirst from './test-first/case.js';
import widgetYesno from './widget-yesno/case.js';

export const CASES: EvalCase[] = [widgetYesno, statusMarks, prLink, plainSummary, testFirst, reviewGate, routingVolume, buildsDdpath];
