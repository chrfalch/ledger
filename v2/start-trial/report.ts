import { captureRemoteWorkflowBaseline } from '../baseline/workflows.js';
import { rehearse } from './run.js';

const trials = await rehearse();
const baseline = captureRemoteWorkflowBaseline();
const remote = baseline.scenarios.find(s => s.scenarioId === 'remote-mailbox-start-pickup-report-arrive');
if (remote?.outcomeStatus !== 'requested->launched->arrived') throw Error('B1 remote workflow did not complete');
console.log(JSON.stringify({
  scope: 'Loopback only. Modeled operator submissions from ready controls. Timing endpoints differ.',
  b1: { revision: baseline.baselineRevision, scenario: remote.scenarioId,
    manualSteps: ['Submit start with --on host-b'], manualRepairRequired: remote.metrics.manualRepairRequired,
    throughSimulatedArrivalMs: remote.durationMs },
  narrowerV1: { reference: 'b1', reason: 'R1 early local settings validation leaves remote mailbox unchanged. No independent timing.' },
  v2ThroughReservation: trials,
}, null, 2));
